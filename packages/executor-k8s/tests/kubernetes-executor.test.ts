import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IRStage, IRStep } from "@flowwright/core";
import type { StepRunContext, WorkspaceIo } from "@flowwright/runtime";
import { buildExecCommand, buildPodSpec, k8sName, KubernetesExecutor } from "../src/kubernetes-executor.js";
import { exitCodeFromStatus, type ExecOptions, type KubeClient, type PodManifest } from "../src/kube-client.js";

const stage = (over: Partial<IRStage> = {}): IRStage => ({
  id: "test",
  name: "Test",
  needs: [],
  container: "node:22",
  when: { kind: "always" },
  timeout: null,
  continueOnError: false,
  retries: 0,
  steps: [],
  produces: [],
  cacheKeys: [],
  dynamic: false,
  ...over,
});

const io: WorkspaceIo = { log: () => {}, signal: new AbortController().signal };

/** Fake KubeClient recording every call; behavior overridable per test. */
function fakeClient(over: Partial<KubeClient> = {}): { client: KubeClient; calls: string[] } {
  const calls: string[] = [];
  const client: KubeClient = {
    canListPods: async () => true,
    createPod: async (pod: PodManifest) => void calls.push(`createPod:${pod.metadata.name}`),
    deletePod: async (name) => void calls.push(`deletePod:${name}`),
    readPodStatus: async () => ({ phase: "Running", containers: [{ name: "main", running: true }] }),
    createSecret: async (name) => void calls.push(`createSecret:${name}`),
    deleteSecret: async (name) => void calls.push(`deleteSecret:${name}`),
    createPvc: async (name) => void calls.push(`createPvc:${name}`),
    deletePvc: async (name) => void calls.push(`deletePvc:${name}`),
    exec: async (pod, _c, _cmd, opts?: ExecOptions) => {
      calls.push(`exec:${pod}`);
      opts?.onStdout?.(Buffer.from("out\n"));
      return 0;
    },
    cpTo: async (pod) => void calls.push(`cpTo:${pod}`),
    cpFrom: async (pod) => {
      calls.push(`cpFrom:${pod}`);
      // Empty gzipped tar (two zero blocks) so unpackInto has nothing to write.
      const { gzipSync } = await import("node:zlib");
      return gzipSync(Buffer.alloc(1024));
    },
    ...over,
  };
  return { client, calls };
}

describe("buildPodSpec", () => {
  it("mounts the workspace PVC and holds the stage image open", () => {
    const pod = buildPodSpec(stage(), { name: "fw-stage-test-1", workspace: { kind: "pvc", claimName: "fw-ws-r1" } });
    const main = pod.spec.containers[0]!;
    expect(main.name).toBe("main");
    expect(main.image).toBe("node:22");
    expect(main.command).toEqual(["sh", "-c", "sleep 2147483647"]);
    expect(main.volumeMounts).toEqual([{ name: "workspace", mountPath: "/workspace" }]);
    expect(pod.spec.volumes).toEqual([{ name: "workspace", persistentVolumeClaim: { claimName: "fw-ws-r1" } }]);
    expect(pod.spec.restartPolicy).toBe("Never");
  });

  it("adds services as extra containers in the same pod, with host aliases", () => {
    const pod = buildPodSpec(
      stage({ services: [{ name: "db", image: "postgres:16", env: { POSTGRES_PASSWORD: "x" }, args: ["-c", "fsync=off"] }] }),
      { name: "p", workspace: { kind: "pvc", claimName: "v" } },
    );
    expect(pod.spec.containers.map((c) => c.name)).toEqual(["main", "svc-db"]);
    const svc = pod.spec.containers[1]!;
    expect(svc.image).toBe("postgres:16");
    expect(svc.env).toEqual([{ name: "POSTGRES_PASSWORD", value: "x" }]);
    expect(svc.args).toEqual(["-c", "fsync=off"]);
    expect(pod.spec.hostAliases).toEqual([{ ip: "127.0.0.1", hostnames: ["db"] }]);
  });

  it("delivers credential env via the Secret (never inline) and mounts credential files", () => {
    const pod = buildPodSpec(stage(), {
      name: "p",
      workspace: { kind: "pvc", claimName: "v" },
      credentials: {
        secretName: "fw-cred-1",
        envKeys: ["NPM_TOKEN"],
        files: [{ key: "KEYFILE", containerPath: "/run/flowwright-creds/KEYFILE", env: "KEYFILE" }],
      },
    });
    const main = pod.spec.containers[0]!;
    expect(main.env).toEqual([
      { name: "NPM_TOKEN", valueFrom: { secretKeyRef: { name: "fw-cred-1", key: "NPM_TOKEN" } } },
      { name: "KEYFILE", value: "/run/flowwright-creds/KEYFILE" },
    ]);
    expect(JSON.stringify(pod)).not.toContain("secret-value");
    expect(main.volumeMounts).toContainEqual({ name: "credentials", mountPath: "/run/flowwright-creds", readOnly: true });
    expect(pod.spec.volumes).toContainEqual({
      name: "credentials",
      secret: { secretName: "fw-cred-1", items: [{ key: "KEYFILE", path: "KEYFILE" }] },
    });
  });

  it("emptyDir mode: emits an emptyDir workspace volume plus the fw-ws shuttle container", () => {
    const pod = buildPodSpec(stage(), { name: "p", workspace: { kind: "emptyDir" } });
    expect(pod.spec.volumes).toContainEqual({ name: "workspace", emptyDir: {} });
    const shuttle = pod.spec.containers.find((c) => c.name === "fw-ws")!;
    expect(shuttle.image).toBe("busybox:1.36");
    expect(shuttle.volumeMounts).toEqual([{ name: "workspace", mountPath: "/workspace" }]);
  });

  it("applies imagePullSecrets, serviceAccount, and default resources", () => {
    const pod = buildPodSpec(stage(), {
      name: "p",
      workspace: { kind: "pvc", claimName: "v" },
      imagePullSecrets: ["regcred"],
      serviceAccount: "flowwright",
      resources: { cpuRequest: "500m", cpuLimit: "2", memoryLimit: "1Gi" },
    });
    expect(pod.spec.imagePullSecrets).toEqual([{ name: "regcred" }]);
    expect(pod.spec.serviceAccountName).toBe("flowwright");
    expect(pod.spec.containers[0]!.resources).toEqual({ requests: { cpu: "500m" }, limits: { cpu: "2", memory: "1Gi" } });
  });
});

describe("buildExecCommand", () => {
  it("wraps an exec step in sh -c with a cd, keeping argv intact", () => {
    const step: IRStep = { id: "test:0", shell: false, cmd: ["pnpm", "test"], raw: null, cwd: ".", env: {}, timeout: null };
    expect(buildExecCommand(step, "/workspace")).toEqual(["sh", "-c", 'cd "$0" || exit 1\nexec "$@"', "/workspace", "pnpm", "test"]);
  });

  it("prefixes non-secret step env via env(1) and runs raw shell steps through sh", () => {
    const step: IRStep = { id: "b:0", shell: true, cmd: null, raw: "a | b", cwd: "pkg", env: { NODE_ENV: "test" }, timeout: null };
    expect(buildExecCommand(step, "/workspace/pkg")).toEqual(["env", "NODE_ENV=test", "sh", "-c", 'cd "$0" || exit 1\na | b', "/workspace/pkg"]);
  });
});

describe("k8sName", () => {
  it("produces RFC1123-safe names", () => {
    expect(k8sName("fw-stage-Build_All-1")).toBe("fw-stage-build-all-1");
    expect(k8sName("x".repeat(80))).toHaveLength(63);
  });
});

describe("exitCodeFromStatus", () => {
  it("maps Success to 0 and NonZeroExitCode causes to the code", () => {
    expect(exitCodeFromStatus({ status: "Success" })).toBe(0);
    expect(exitCodeFromStatus({ status: "Failure", details: { causes: [{ reason: "ExitCode", message: "3" }] } })).toBe(3);
    expect(exitCodeFromStatus(undefined)).toBe(null);
  });
});

describe("KubernetesExecutor lifecycle", () => {
  const ctx = (over: Partial<StepRunContext> = {}): StepRunContext => ({
    cwd: process.cwd(),
    env: {},
    signal: new AbortController().signal,
    onOutput: () => {},
    ...over,
  });
  const step: IRStep = { id: "test:0", shell: false, cmd: ["true"], raw: null, cwd: ".", env: {}, timeout: null };

  it("runs prepareWorkspace → prepareStage → run → finalizeStage → finalizeWorkspace in order", async () => {
    const { client, calls } = fakeClient();
    const exec = new KubernetesExecutor(client);
    const dir = mkdtempSync(join(tmpdir(), "fw-k8s-"));
    writeFileSync(join(dir, "f.txt"), "x");
    try {
      const mount = await exec.prepareWorkspace("run1", dir, io);
      expect(mount).toEqual({ kind: "volume", name: "fw-ws-run1" });
      const res = await exec.prepareStage(stage(), io, { workspaceMount: mount });
      expect(res.network).toMatch(/^fw-stage-test-/);
      const out: string[] = [];
      const r = await exec.run(step, ctx({ container: "node:22", network: res.network!, onOutput: (_s, c) => out.push(c) }));
      expect(r).toEqual({ status: "success", exitCode: 0 });
      expect(out.join("")).toContain("out");
      await exec.finalizeStage(stage(), res, io);
      await exec.finalizeWorkspace("run1", dir, mount, io);

      const kinds = calls.map((c) => c.split(":")[0]);
      // PVC first, seeded via a helper pod; the stage pod execs the step; teardown last.
      expect(kinds).toEqual(["createPvc", "createPod", "cpTo", "deletePod", "createPod", "exec", "deletePod", "createPod", "cpFrom", "deletePod", "deletePvc"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates and deletes a per-stage credential Secret, never putting values in the pod spec", async () => {
    let createdPod: PodManifest | undefined;
    const { client, calls } = fakeClient({
      createPod: async (pod) => {
        createdPod = pod;
      },
    });
    const exec = new KubernetesExecutor(client);
    const res = await exec.prepareStage(stage(), io, {
      workspaceMount: { kind: "volume", name: "v" },
      credentialEnv: { NPM_TOKEN: "secret-value" },
    });
    expect(calls.some((c) => c.startsWith("createSecret:fw-cred-test-"))).toBe(true);
    expect(JSON.stringify(createdPod)).not.toContain("secret-value");
    await exec.finalizeStage(stage(), res, io);
    expect(calls.some((c) => c.startsWith("deleteSecret:fw-cred-test-"))).toBe(true);
  });

  it("fails closed when prepareStage runs without a PVC workspace", async () => {
    const { client } = fakeClient();
    const exec = new KubernetesExecutor(client);
    await expect(exec.prepareStage(stage(), io, {})).rejects.toThrow(/PVC workspace/);
  });

  it("deletes the pod and resolves cancelled when the step is aborted", async () => {
    const deleted: string[] = [];
    let releaseExec: (() => void) | undefined;
    const { client } = fakeClient({
      deletePod: async (name) => {
        deleted.push(name);
        releaseExec?.();
      },
      exec: () => new Promise((r) => (releaseExec = () => r(null))),
    });
    const exec = new KubernetesExecutor(client);
    const ac = new AbortController();
    const running = exec.run(step, ctx({ container: "node:22", network: "fw-stage-test-abc", signal: ac.signal }));
    ac.abort();
    expect(await running).toEqual({ status: "cancelled", exitCode: null });
    expect(deleted).toEqual(["fw-stage-test-abc"]);
  });

  it("falls back to local execution for non-container steps", async () => {
    const { client, calls } = fakeClient();
    const exec = new KubernetesExecutor(client);
    const r = await exec.run(step, ctx());
    expect(r.status).toBe("success");
    expect(calls).toEqual([]);
  });

  it("prepareStage fails fast when a container terminates (crashed sidecar), naming it", async () => {
    const { client, calls } = fakeClient({
      readPodStatus: async () => ({
        phase: "Running",
        containers: [
          { name: "main", running: true },
          { name: "svc-db", running: false, terminated: { exitCode: 1, reason: "Error" } },
        ],
      }),
    });
    const exec = new KubernetesExecutor(client);
    await expect(
      exec.prepareStage(stage({ services: [{ name: "db", image: "postgres:16" }] }), io, { workspaceMount: { kind: "volume", name: "v" } }),
    ).rejects.toThrow(/svc-db.*Error, exit 1/);
    // the failed pod is torn down
    expect(calls.some((c) => c.startsWith("deletePod:fw-stage-test-"))).toBe(true);
  });

  it("waits until every container is running, not just the pod phase", async () => {
    let polls = 0;
    const { client } = fakeClient({
      readPodStatus: async () => ({
        phase: "Running",
        containers: [
          { name: "main", running: true },
          { name: "svc-db", running: ++polls >= 3 },
        ],
      }),
    });
    const exec = new KubernetesExecutor(client);
    const res = await exec.prepareStage(stage({ services: [{ name: "db", image: "postgres:16" }] }), io, { workspaceMount: { kind: "volume", name: "v" } });
    expect(res.network).toBeDefined();
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it("emptyDir mode: no PVC; seeds the pod via fw-ws after start and copies back in finalizeStage", async () => {
    const containerCalls: string[] = [];
    const { client, calls } = fakeClient({
      cpTo: async (pod, container) => void containerCalls.push(`cpTo:${pod}:${container}`),
      cpFrom: async (pod, container) => {
        containerCalls.push(`cpFrom:${pod}:${container}`);
        const { gzipSync } = await import("node:zlib");
        return gzipSync(Buffer.alloc(1024));
      },
    });
    const exec = new KubernetesExecutor(client, { workspace: "emptyDir" });
    const dir = mkdtempSync(join(tmpdir(), "fw-k8s-ed-"));
    writeFileSync(join(dir, "f.txt"), "x");
    try {
      const mount = await exec.prepareWorkspace("run1", dir, io);
      expect(mount).toEqual({ kind: "bind" });
      expect(calls.filter((c) => c.startsWith("createPvc"))).toEqual([]);
      const res = await exec.prepareStage(stage(), io, { workspaceMount: mount, cwd: dir });
      expect(containerCalls).toEqual([`cpTo:${res.network}:fw-ws`]);
      await exec.finalizeStage(stage(), res, io);
      expect(containerCalls[1]).toBe(`cpFrom:${res.network}:fw-ws`);
      // seed after createPod, retrieve before deletePod, and no PVC anywhere
      expect(calls.map((c) => c.split(":")[0])).toEqual(["createPod", "deletePod"]);
      await exec.finalizeWorkspace("run1", dir, mount, io);
      expect(calls.filter((c) => c.startsWith("deletePvc"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors the workspaceSize option on the PVC", async () => {
    let storage: string | undefined;
    const { client } = fakeClient({
      createPvc: async (_name, opts) => {
        storage = opts.storage;
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "fw-k8s-sz-"));
    try {
      await new KubernetesExecutor(client, { workspaceSize: "50Gi" }).prepareWorkspace("run1", dir, io);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(storage).toBe("50Gi");
  });

  it("emptyDir mode: prepareStage requires the host cwd", async () => {
    const { client } = fakeClient();
    const exec = new KubernetesExecutor(client, { workspace: "emptyDir" });
    await expect(exec.prepareStage(stage(), io, { workspaceMount: { kind: "bind" } })).rejects.toThrow(/setup\.cwd/);
  });
});
