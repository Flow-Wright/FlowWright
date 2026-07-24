/**
 * The one seam between the executor and the cluster: every Kubernetes API call
 * the executor makes goes through this interface, so unit tests substitute a
 * fake and the real implementation is the only code touching
 * `@kubernetes/client-node`. A client is bound to one namespace.
 */
import { Readable, Writable } from "node:stream";
import { CoreV1Api, Exec, KubeConfig, type V1Pod, type V1Status } from "@kubernetes/client-node";

/** Minimal pod manifest shape the executor builds (a structural subset of V1Pod). */
export interface PodManifest {
  metadata: { name: string; labels?: Record<string, string> };
  spec: {
    restartPolicy: "Never";
    containers: Array<{
      name: string;
      image: string;
      command?: string[];
      args?: string[];
      env?: Array<{ name: string; value?: string; valueFrom?: { secretKeyRef: { name: string; key: string } } }>;
      volumeMounts?: Array<{ name: string; mountPath: string; readOnly?: boolean }>;
      resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
    }>;
    volumes?: Array<
      | { name: string; persistentVolumeClaim: { claimName: string } }
      | { name: string; emptyDir: Record<string, never> }
      | { name: string; secret: { secretName: string; items?: Array<{ key: string; path: string }> } }
    >;
    hostAliases?: Array<{ ip: string; hostnames: string[] }>;
    imagePullSecrets?: Array<{ name: string }>;
    serviceAccountName?: string;
  };
}

export interface ExecOptions {
  /** Bytes streamed to the command's stdin, then stdin is closed. */
  readonly stdin?: Buffer;
  readonly onStdout?: (chunk: Buffer) => void;
  readonly onStderr?: (chunk: Buffer) => void;
}

/** Pod phase + per-container run state (from `status.containerStatuses`). */
export interface PodStatus {
  /** `Pending`/`Running`/`Succeeded`/`Failed`/`Unknown`. */
  readonly phase: string;
  readonly containers: ReadonlyArray<{
    readonly name: string;
    readonly running: boolean;
    /** Set when the container has terminated (e.g. a crashed sidecar). */
    readonly terminated?: { readonly exitCode: number; readonly reason?: string };
  }>;
}

export interface KubeClient {
  /** Probe: can this client list pods in its namespace? */
  canListPods(): Promise<boolean>;
  createPod(pod: PodManifest): Promise<void>;
  /** Background-propagation delete; resolves even if the pod is already gone. */
  deletePod(name: string): Promise<void>;
  readPodStatus(name: string): Promise<PodStatus>;
  createSecret(name: string, stringData: Record<string, string>): Promise<void>;
  deleteSecret(name: string): Promise<void>;
  createPvc(name: string, opts: { accessModes: string[]; storage: string; storageClassName?: string }): Promise<void>;
  deletePvc(name: string): Promise<void>;
  /** Exec a command in a pod container, streaming output. Resolves the exit
   * code, or `null` when it can't be determined (e.g. the pod was deleted). */
  exec(pod: string, container: string, command: string[], opts?: ExecOptions): Promise<number | null>;
  /** Unpack a gzipped tar stream into `dir` inside the container (tar-based `cp`). */
  cpTo(pod: string, container: string, dir: string, targz: Buffer): Promise<void>;
  /** Pack `dir` inside the container into a gzipped tar (tar-based `cp`). */
  cpFrom(pod: string, container: string, dir: string): Promise<Buffer>;
}

export interface KubeClientConfig {
  readonly namespace: string;
  /** Explicit kubeconfig file path; default = standard kubeconfig resolution. */
  readonly kubeconfig?: string;
  /** Use the in-cluster service-account config (running inside a pod). */
  readonly inCluster?: boolean;
  /** kubeconfig context to select. */
  readonly context?: string;
}

/** Exit code from an exec's final V1Status frame. */
export function exitCodeFromStatus(status: V1Status | undefined): number | null {
  if (status === undefined) return null;
  if (status.status === "Success") return 0;
  const cause = status.details?.causes?.find((c) => c.reason === "ExitCode");
  if (cause?.message !== undefined) {
    const code = Number(cause.message);
    return Number.isInteger(code) ? code : null;
  }
  return null;
}

/** Real client wrapping `@kubernetes/client-node`. */
export function createKubeClient(cfg: KubeClientConfig): KubeClient {
  const kc = new KubeConfig();
  if (cfg.inCluster === true) kc.loadFromCluster();
  else if (cfg.kubeconfig !== undefined) kc.loadFromFile(cfg.kubeconfig);
  else kc.loadFromDefault();
  if (cfg.context !== undefined) kc.setCurrentContext(cfg.context);
  const api = kc.makeApiClient(CoreV1Api);
  const namespace = cfg.namespace;

  const runExec = (pod: string, container: string, command: string[], opts: ExecOptions = {}): Promise<number | null> =>
    new Promise((settle, reject) => {
      let exitCode: number | null = null;
      let sawStatus = false;
      const stdout = new Writable({
        write(chunk: Buffer, _enc, cb) {
          opts.onStdout?.(chunk);
          cb();
        },
      });
      const stderr = new Writable({
        write(chunk: Buffer, _enc, cb) {
          opts.onStderr?.(chunk);
          cb();
        },
      });
      const stdin = opts.stdin !== undefined ? Readable.from([opts.stdin]) : null;
      new Exec(kc)
        .exec(namespace, pod, container, command, stdout, stderr, stdin, false, (status) => {
          sawStatus = true;
          exitCode = exitCodeFromStatus(status);
        })
        .then((ws) => {
          ws.on("close", () => settle(sawStatus ? exitCode : null));
          ws.on("error", () => settle(sawStatus ? exitCode : null));
        })
        .catch(reject);
    });

  return {
    async canListPods(): Promise<boolean> {
      try {
        await api.listNamespacedPod({ namespace, limit: 1 });
        return true;
      } catch {
        return false;
      }
    },
    async createPod(pod: PodManifest): Promise<void> {
      await api.createNamespacedPod({ namespace, body: pod as V1Pod });
    },
    async deletePod(name: string): Promise<void> {
      await api.deleteNamespacedPod({ name, namespace, propagationPolicy: "Background", gracePeriodSeconds: 0 }).catch(() => {});
    },
    async readPodStatus(name: string): Promise<PodStatus> {
      const pod = await api.readNamespacedPod({ name, namespace });
      return {
        phase: pod.status?.phase ?? "Unknown",
        containers: (pod.status?.containerStatuses ?? []).map((c) => ({
          name: c.name,
          running: c.state?.running !== undefined,
          ...(c.state?.terminated !== undefined
            ? { terminated: { exitCode: c.state.terminated.exitCode, ...(c.state.terminated.reason !== undefined ? { reason: c.state.terminated.reason } : {}) } }
            : {}),
        })),
      };
    },
    async createSecret(name: string, stringData: Record<string, string>): Promise<void> {
      await api.createNamespacedSecret({ namespace, body: { metadata: { name }, stringData } });
    },
    async deleteSecret(name: string): Promise<void> {
      await api.deleteNamespacedSecret({ name, namespace }).catch(() => {});
    },
    async createPvc(name: string, opts: { accessModes: string[]; storage: string; storageClassName?: string }): Promise<void> {
      await api.createNamespacedPersistentVolumeClaim({
        namespace,
        body: {
          metadata: { name },
          spec: {
            accessModes: opts.accessModes,
            resources: { requests: { storage: opts.storage } },
            ...(opts.storageClassName !== undefined ? { storageClassName: opts.storageClassName } : {}),
          },
        },
      });
    },
    async deletePvc(name: string): Promise<void> {
      await api.deleteNamespacedPersistentVolumeClaim({ name, namespace }).catch(() => {});
    },
    exec: runExec,
    async cpTo(pod: string, container: string, dir: string, targz: Buffer): Promise<void> {
      const code = await runExec(pod, container, ["tar", "-xzf", "-", "-C", dir], { stdin: targz });
      if (code !== 0) throw new Error(`tar extract in ${pod}:${dir} failed (exit ${code ?? "unknown"})`);
    },
    async cpFrom(pod: string, container: string, dir: string): Promise<Buffer> {
      const chunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      const code = await runExec(pod, container, ["tar", "-czf", "-", "-C", dir, "."], {
        onStdout: (c) => chunks.push(c),
        onStderr: (c) => errChunks.push(c),
      });
      if (code !== 0) throw new Error(`tar pack in ${pod}:${dir} failed: ${Buffer.concat(errChunks).toString().trim()}`);
      return Buffer.concat(chunks);
    },
  };
}
