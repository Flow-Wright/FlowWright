/**
 * Kubernetes executor: runs each container stage as one Pod on a cluster, over
 * the same execution-plan IR as the local and Docker executors.
 *
 * - `prepareWorkspace` creates a per-run PVC and seeds it from the host
 *   workspace via a helper pod + a tar exec stream; `finalizeWorkspace` copies
 *   the workspace back (so declared `produces` are collectable) and drops the PVC.
 *   In `emptyDir` mode (clusters without usable persistent storage) there is no
 *   PVC: each stage pod gets an emptyDir seeded from the host workspace via a
 *   `fw-ws` helper container and copied back after the stage — inter-stage
 *   propagation goes through the host.
 * - `prepareStage` creates the stage Pod: the stage image held open with a
 *   sleep, `services` as extra containers in the same Pod, the workspace PVC
 *   mounted at /workspace, and a per-stage Secret for credential material.
 * - `run` execs each step in the stage Pod's main container, streaming output;
 *   steps without a container fall back to local execution.
 *
 * Containers in one Pod share a network namespace, so a step reaches a service
 * at `localhost:<port>`; `hostAliases` additionally map each service's `name`
 * to 127.0.0.1 so `http://<name>` works like the Docker executor's alias.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { isWriteStep, type IRStage, type IRStep } from "@flowwright/core";
import {
  LocalShellExecutor,
  packPath,
  unpackInto,
  writeStep,
  type StageResources,
  type StageSetup,
  type StepExecutor,
  type StepRunContext,
  type StepRunResult,
  type WorkspaceIo,
  type WorkspaceMount,
} from "@flowwright/runtime";
import type { KubeClient, PodManifest } from "./kube-client.js";

const MOUNT = "/workspace";
const CRED_DIR = "/run/flowwright-creds";
/** Holds a container open so steps can exec into it (busybox `sleep` has no `infinity`). */
const HOLD_COMMAND = ["sh", "-c", "sleep 2147483647"];
/** Tiny image (with tar+gzip) used by the workspace helper pod. */
const HELPER_IMAGE = "busybox:1.36";
/** How long to wait for a pod to reach Running (covers image pulls). */
const POD_START_TIMEOUT_MS = 300_000;
const DEFAULT_WORKSPACE_SIZE = "10Gi";
/** Workspace-shuttle helper container in emptyDir mode (the stage image may lack tar). */
const WS_HELPER = "fw-ws";

/** Default requests/limits applied to the stage's main container. */
export interface PodResources {
  readonly cpuRequest?: string;
  readonly cpuLimit?: string;
  readonly memoryRequest?: string;
  readonly memoryLimit?: string;
}

/** Per-worker Kubernetes settings, fixed for the executor's lifetime. */
export interface KubernetesExecutorOptions {
  /** Workspace strategy. `pvc` (default): one per-run PVC shared by the run's
   * stage pods. `emptyDir`: no PVC — each stage pod gets a pod-local emptyDir
   * seeded from the host workspace and copied back after the stage, for
   * clusters without usable persistent storage. */
  readonly workspace?: "pvc" | "emptyDir";
  /** Per-run workspace PVC size (default `10Gi`). */
  readonly workspaceSize?: string;
  /** StorageClass for the per-run workspace PVC. When set the PVC asks for
   * ReadWriteMany (parallel stage pods on any node); without it the cluster's
   * default class is used with ReadWriteOnce. */
  readonly storageClass?: string;
  /** serviceAccountName for stage pods. */
  readonly serviceAccount?: string;
  /** Names of existing image-pull secrets referenced by stage pods. */
  readonly imagePullSecrets?: readonly string[];
  readonly resources?: PodResources;
}

/** Options for {@link buildPodSpec} — pure input, for testability. */
export interface StagePodOptions {
  readonly name: string;
  /** Workspace source mounted at /workspace: the per-run PVC, or a pod-local
   * emptyDir (which adds the `fw-ws` shuttle container). */
  readonly workspace: { readonly kind: "pvc"; readonly claimName: string } | { readonly kind: "emptyDir" };
  /** Per-stage Secret holding credential material, if the stage declares any. */
  readonly credentials?: {
    readonly secretName: string;
    /** Env var names whose values live in the Secret (same keys). */
    readonly envKeys: readonly string[];
    /** File bindings: Secret `key` mounted at `containerPath`, `env` points there. */
    readonly files: ReadonlyArray<{ readonly key: string; readonly containerPath: string; readonly env: string }>;
  };
  readonly serviceAccount?: string;
  readonly imagePullSecrets?: readonly string[];
  readonly resources?: PodResources;
}

/** RFC 1123 label-safe resource name (lowercase alphanumeric + dashes, ≤63). */
export function k8sName(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 63)
      .replace(/-+$/g, "") || "fw"
  );
}

/** Build the stage Pod manifest. Pure, for testability. */
export function buildPodSpec(stage: IRStage, o: StagePodOptions): PodManifest {
  const creds = o.credentials;
  const workspaceMount = { name: "workspace", mountPath: MOUNT };
  const credMounts = creds !== undefined && creds.files.length > 0 ? [{ name: "credentials", mountPath: CRED_DIR, readOnly: true }] : [];
  // Credential env comes from the Secret (never inline values or argv); file
  // env vars point at the Secret's in-pod mount path.
  const env = [
    ...(creds?.envKeys ?? []).map((name) => ({ name, valueFrom: { secretKeyRef: { name: creds!.secretName, key: name } } })),
    ...(creds?.files ?? []).map((f) => ({ name: f.env, value: f.containerPath })),
  ];
  const resources = {
    requests: {
      ...(o.resources?.cpuRequest !== undefined ? { cpu: o.resources.cpuRequest } : {}),
      ...(o.resources?.memoryRequest !== undefined ? { memory: o.resources.memoryRequest } : {}),
    },
    limits: {
      ...(o.resources?.cpuLimit !== undefined ? { cpu: o.resources.cpuLimit } : {}),
      ...(o.resources?.memoryLimit !== undefined ? { memory: o.resources.memoryLimit } : {}),
    },
  };
  const hasResources = Object.keys(resources.requests).length > 0 || Object.keys(resources.limits).length > 0;

  const containers: PodManifest["spec"]["containers"] = [];
  if (stage.container !== undefined) {
    containers.push({
      name: "main",
      image: stage.container,
      command: [...HOLD_COMMAND],
      volumeMounts: [workspaceMount, ...credMounts],
      ...(env.length > 0 ? { env } : {}),
      ...(hasResources ? { resources } : {}),
    });
  }
  // In emptyDir mode a busybox shuttle container also mounts the workspace so
  // it can be seeded/retrieved with tar even when the stage image lacks it.
  if (o.workspace.kind === "emptyDir") {
    containers.push({ name: WS_HELPER, image: HELPER_IMAGE, command: [...HOLD_COMMAND], volumeMounts: [workspaceMount] });
  }
  // Services share the pod's network namespace: steps reach them on localhost,
  // and hostAliases make each service's name resolve there too.
  const services = stage.services ?? [];
  for (const svc of services) {
    containers.push({
      name: k8sName(`svc-${svc.name}`),
      image: svc.image,
      ...(svc.args !== undefined && svc.args.length > 0 ? { args: [...svc.args] } : {}),
      ...(svc.env !== undefined && Object.keys(svc.env).length > 0
        ? { env: Object.entries(svc.env).map(([name, value]) => ({ name, value })) }
        : {}),
    });
  }

  return {
    metadata: { name: o.name, labels: { "app.kubernetes.io/managed-by": "flowwright", "flowwright.dev/stage": k8sName(stage.id) } },
    spec: {
      restartPolicy: "Never",
      containers,
      volumes: [
        o.workspace.kind === "pvc" ? { name: "workspace", persistentVolumeClaim: { claimName: o.workspace.claimName } } : { name: "workspace", emptyDir: {} },
        ...(creds !== undefined && creds.files.length > 0
          ? [{ name: "credentials", secret: { secretName: creds.secretName, items: creds.files.map((f) => ({ key: f.key, path: posix.basename(f.containerPath) })) } }]
          : []),
      ],
      ...(services.length > 0 ? { hostAliases: [{ ip: "127.0.0.1", hostnames: services.map((s) => s.name) }] } : {}),
      ...(o.imagePullSecrets !== undefined && o.imagePullSecrets.length > 0 ? { imagePullSecrets: o.imagePullSecrets.map((name) => ({ name })) } : {}),
      ...(o.serviceAccount !== undefined ? { serviceAccountName: o.serviceAccount } : {}),
    },
  };
}

/** The exec argv for one step: `cd` into the workdir via `sh -c` (exec has no
 * workdir parameter), with non-secret step env applied via `env(1)` — never
 * credential values, which reach the pod through its Secret. */
export function buildExecCommand(step: IRStep, workdir: string): string[] {
  if (isWriteStep(step)) throw new Error("write steps are materialized host-side, not exec'd");
  const kvs = Object.entries(step.env).map(([k, v]) => `${k}=${v}`);
  const prefix = kvs.length > 0 ? ["env", ...kvs] : [];
  return step.shell
    ? [...prefix, "sh", "-c", `cd "$0" || exit 1\n${step.raw}`, workdir]
    : [...prefix, "sh", "-c", 'cd "$0" || exit 1\nexec "$@"', workdir, ...step.cmd];
}

export class KubernetesExecutor implements StepExecutor {
  private readonly local = new LocalShellExecutor();
  /** emptyDir mode: host cwd per stage pod, so finalizeStage can copy back. */
  private readonly podCwd = new Map<string, string>();

  constructor(
    private readonly client: KubeClient,
    private readonly opts: KubernetesExecutorOptions = {},
  ) {}

  /** Exec the step in the stage pod (its name arrives via `ctx.network`, set by
   * {@link prepareStage}); non-container steps run locally. */
  run(step: IRStep, ctx: StepRunContext): Promise<StepRunResult> {
    if (isWriteStep(step)) return writeStep(step, ctx);
    if (ctx.container === undefined) return this.local.run(step, ctx);
    const pod = ctx.network;
    if (pod === undefined) {
      ctx.onOutput("stderr", "no stage pod available for a container step (prepareStage did not run)\n");
      return Promise.resolve({ status: "failed", exitCode: null });
    }
    return this.execStep(step, ctx, pod);
  }

  private async execStep(step: IRStep, ctx: StepRunContext, pod: string): Promise<StepRunResult> {
    const workdir = step.cwd === "." || step.cwd === "" ? MOUNT : posix.join(MOUNT, step.cwd.split("\\").join("/"));
    let cancelled = false;
    let timedOut = false;
    // Deleting the pod is the only way to kill a running exec; a timed-out or
    // cancelled step therefore takes its stage's pod with it (the stage is
    // failing/cancelled anyway).
    const kill = (): void => {
      void this.client.deletePod(pod).catch(() => {});
    };
    const onAbort = (): void => {
      cancelled = true;
      kill();
    };
    let deadline: NodeJS.Timeout | undefined;
    if (ctx.signal.aborted) onAbort();
    else ctx.signal.addEventListener("abort", onAbort, { once: true });
    if (ctx.timeoutMs !== undefined) {
      deadline = setTimeout(() => {
        timedOut = true;
        kill();
      }, ctx.timeoutMs);
      deadline.unref();
    }

    let exitCode: number | null = null;
    let execError: string | undefined;
    try {
      exitCode = await this.client.exec(pod, "main", buildExecCommand(step, workdir), {
        onStdout: (c) => ctx.onOutput("stdout", c.toString()),
        onStderr: (c) => ctx.onOutput("stderr", c.toString()),
      });
    } catch (err) {
      execError = (err as Error).message;
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      ctx.signal.removeEventListener("abort", onAbort);
    }

    if (timedOut) {
      ctx.onOutput("stderr", `step timed out after ${ctx.timeoutMs}ms\n`);
      return { status: "failed", exitCode: null };
    }
    if (cancelled) return { status: "cancelled", exitCode: null };
    if (execError !== undefined) {
      ctx.onOutput("stderr", `${execError}\n`);
      return { status: "failed", exitCode: null };
    }
    if (exitCode === null) return { status: "failed", exitCode: null };
    return { status: exitCode === 0 ? "success" : "failed", exitCode };
  }

  /** Create the per-run workspace PVC and seed it from the host workspace.
   * emptyDir mode has no run-level storage — each stage pod is seeded from the
   * host in {@link prepareStage} instead. */
  async prepareWorkspace(runId: string, hostCwd: string, io: WorkspaceIo): Promise<WorkspaceMount> {
    if (this.opts.workspace === "emptyDir") return { kind: "bind" };
    const pvc = k8sName(`fw-ws-${runId}`);
    io.log(`shipping workspace to PVC ${pvc}`);
    await this.client.createPvc(pvc, {
      // RWX needs an explicit class; the default class is commonly RWO-only.
      accessModes: [this.opts.storageClass !== undefined ? "ReadWriteMany" : "ReadWriteOnce"],
      storage: this.opts.workspaceSize ?? DEFAULT_WORKSPACE_SIZE,
      ...(this.opts.storageClass !== undefined ? { storageClassName: this.opts.storageClass } : {}),
    });
    // The workspace is tarred in memory.
    // packPath prefixes a type byte; strip it to get a plain .tar.gz for tar(1).
    const targz = packPath(resolve(hostCwd)).subarray(1);
    await this.withHelperPod(pvc, io, (helper) => this.client.cpTo(helper, "main", MOUNT, Buffer.from(targz)));
    return { kind: "volume", name: pvc };
  }

  /** Copy the workspace back to the host (so `produces` are collectable) and
   * drop the PVC. Best-effort; never throws. */
  async finalizeWorkspace(_runId: string, hostCwd: string, mount: WorkspaceMount, io: WorkspaceIo): Promise<void> {
    if (mount.kind !== "volume") return;
    try {
      io.log(`retrieving workspace from PVC ${mount.name}`);
      await this.withHelperPod(mount.name, io, async (helper) => {
        const targz = await this.client.cpFrom(helper, "main", MOUNT);
        // Re-prefix the directory type byte so unpackInto restores the tree shape.
        unpackInto(Buffer.concat([Buffer.from([0]), targz]), resolve(hostCwd));
      });
    } catch {
      /* best-effort: outputs are collected on a best-effort basis */
    }
    await this.client.deletePvc(mount.name).catch(() => {});
  }

  /** Create the stage's Pod (+ credential Secret) and wait for it to be Running.
   * The pod name is returned as `network` so steps receive it via `ctx.network`. */
  async prepareStage(stage: IRStage, io: WorkspaceIo, setup: StageSetup = {}): Promise<StageResources> {
    const emptyDir = this.opts.workspace === "emptyDir";
    if (!emptyDir && setup.workspaceMount?.kind !== "volume") {
      throw new Error("the Kubernetes executor needs a PVC workspace (prepareWorkspace did not run)");
    }
    if (emptyDir && setup.cwd === undefined) {
      throw new Error("emptyDir workspace mode needs the host workspace path (setup.cwd)");
    }
    const workspace: StagePodOptions["workspace"] =
      !emptyDir && setup.workspaceMount?.kind === "volume" ? { kind: "pvc", claimName: setup.workspaceMount.name } : { kind: "emptyDir" };
    const suffix = randomBytes(4).toString("hex");
    const pod = k8sName(`fw-stage-${stage.id}-${suffix}`);
    const envKeys = Object.keys(setup.credentialEnv ?? {});
    const files = setup.credentialFiles ?? [];
    let secret: string | undefined;
    let credentials: StagePodOptions["credentials"];
    if (envKeys.length > 0 || files.length > 0) {
      secret = k8sName(`fw-cred-${stage.id}-${suffix}`);
      const stringData: Record<string, string> = { ...setup.credentialEnv };
      const fileBindings = files.map((f) => {
        const key = posix.basename(f.containerPath);
        stringData[key] = readFileSync(f.hostPath, "utf8");
        return { key, containerPath: f.containerPath, env: f.env };
      });
      await this.client.createSecret(secret, stringData);
      credentials = { secretName: secret, envKeys, files: fileBindings };
    }
    try {
      io.log(`starting stage pod ${pod}${(stage.services ?? []).length > 0 ? ` with ${stage.services!.length} service(s)` : ""}`);
      await this.client.createPod(
        buildPodSpec(stage, {
          name: pod,
          workspace,
          ...(credentials !== undefined ? { credentials } : {}),
          ...(this.opts.serviceAccount !== undefined ? { serviceAccount: this.opts.serviceAccount } : {}),
          ...(this.opts.imagePullSecrets !== undefined ? { imagePullSecrets: this.opts.imagePullSecrets } : {}),
          ...(this.opts.resources !== undefined ? { resources: this.opts.resources } : {}),
        }),
      );
      await this.waitForRunning(pod, io.signal);
      if (emptyDir) {
        // Seed the pod-local workspace from the host through the shuttle container.
        io.log(`seeding emptyDir workspace of ${pod}`);
        const targz = packPath(resolve(setup.cwd!)).subarray(1);
        await this.client.cpTo(pod, WS_HELPER, MOUNT, Buffer.from(targz));
        this.podCwd.set(pod, resolve(setup.cwd!));
      }
    } catch (e) {
      await this.client.deletePod(pod).catch(() => {});
      if (secret !== undefined) await this.client.deleteSecret(secret).catch(() => {});
      throw e;
    }
    return { network: pod, ...(secret !== undefined ? { serviceIds: [secret] } : {}) };
  }

  /** Best-effort: in emptyDir mode copy the pod's workspace back to the host
   * (inter-stage propagation goes through the host), then delete the stage pod
   * and its credential Secret. */
  async finalizeStage(_stage: IRStage, res: StageResources, io: WorkspaceIo): Promise<void> {
    const pod = res.network;
    if (pod !== undefined) {
      const cwd = this.podCwd.get(pod);
      if (cwd !== undefined) {
        this.podCwd.delete(pod);
        try {
          io.log(`retrieving emptyDir workspace of ${pod}`);
          const targz = await this.client.cpFrom(pod, WS_HELPER, MOUNT);
          // Re-prefix the directory type byte so unpackInto restores the tree shape.
          unpackInto(Buffer.concat([Buffer.from([0]), targz]), cwd);
        } catch {
          /* best-effort: outputs are collected on a best-effort basis */
        }
      }
      await this.client.deletePod(pod).catch(() => {});
    }
    for (const secret of res.serviceIds ?? []) await this.client.deleteSecret(secret).catch(() => {});
  }

  /** Run `body` against a throwaway helper pod that mounts the workspace PVC. */
  private async withHelperPod(pvc: string, io: WorkspaceIo, body: (helper: string) => Promise<void>): Promise<void> {
    const helper = k8sName(`fw-cp-${randomBytes(4).toString("hex")}`);
    await this.client.createPod({
      metadata: { name: helper, labels: { "app.kubernetes.io/managed-by": "flowwright" } },
      spec: {
        restartPolicy: "Never",
        containers: [{ name: "main", image: HELPER_IMAGE, command: [...HOLD_COMMAND], volumeMounts: [{ name: "workspace", mountPath: MOUNT }] }],
        volumes: [{ name: "workspace", persistentVolumeClaim: { claimName: pvc } }],
      },
    });
    try {
      await this.waitForRunning(helper, io.signal);
      await body(helper);
    } finally {
      await this.client.deletePod(helper).catch(() => {});
    }
  }

  /** Poll until the pod is Running with **every** container running (image
   * pulls make this slow). A terminated container — e.g. a crashed sidecar —
   * fails fast, naming the container and reason. */
  private async waitForRunning(pod: string, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + POD_START_TIMEOUT_MS;
    for (;;) {
      if (signal.aborted) throw new Error(`aborted while waiting for pod ${pod}`);
      const status = await this.client.readPodStatus(pod).catch(() => ({ phase: "Pending", containers: [] }) as const);
      const dead = status.containers.find((c) => c.terminated !== undefined);
      if (dead !== undefined) {
        const t = dead.terminated!;
        throw new Error(`container "${dead.name}" in pod ${pod} terminated (${t.reason ?? "unknown"}, exit ${t.exitCode})`);
      }
      if (status.phase === "Running" && status.containers.length > 0 && status.containers.every((c) => c.running)) return;
      if (status.phase === "Failed" || status.phase === "Succeeded") throw new Error(`pod ${pod} reached phase ${status.phase} before running`);
      if (Date.now() > deadline) throw new Error(`pod ${pod} did not reach Running within ${POD_START_TIMEOUT_MS / 1000}s`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
