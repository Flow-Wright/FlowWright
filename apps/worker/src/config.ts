/**
 * Environment → typed config for the standalone execution worker. Pure and
 * testable; {@link main} reads `process.env` and the cwd, everything else flows
 * from here.
 */
import { resolve } from "node:path";
import { parseLogLevel, type LogLevel, type SecretRef, type WorkerConfigFile } from "@flowwright/control-plane";

export type DockerMode = "auto" | "disabled" | "required";

/** Container-execution settings. `mode` decides whether Docker is used at all;
 * `user`/`pull`/`cpus`/`memory`/`network` shape `docker run`; `registries` are
 * logged into before runs; `host`/`context` target a remote daemon (⇒ the
 * workspace is shipped into a named volume). */
export interface DockerConfig {
  mode: DockerMode;
  user?: string;
  pull?: string;
  cpus?: string;
  memory?: string;
  network?: string;
  host?: string;
  context?: string;
  registries: Array<{ registry: string; username: string; password: SecretRef }>;
}

function parseDockerMode(value: string | undefined): DockerMode {
  return value === "disabled" || value === "required" ? value : "auto";
}

/** Container-execution settings for the Kubernetes executor. Opt-in: the mode
 * is `disabled` unless the config file has a `kubernetes` block (then `auto`
 * by default) or `FW_KUBERNETES` sets it, so a dev kubeconfig is never probed
 * by surprise. */
export interface KubernetesConfig {
  mode: DockerMode;
  kubeconfig?: string;
  inCluster?: boolean;
  context?: string;
  namespace: string;
  serviceAccount?: string;
  workspace?: "pvc" | "emptyDir";
  workspaceSize?: string;
  storageClass?: string;
  imagePullSecrets?: string[];
  resources?: { cpuRequest?: string; cpuLimit?: string; memoryRequest?: string; memoryLimit?: string };
}

export interface WorkerConfig {
  /** Absolute data directory shared with the control plane (holds `state.db`). */
  dataDir: string;
  /** Concurrent runs this worker executes. */
  concurrency: number;
  /** Labels advertised in the inventory (from `FW_WORKER_LABELS`, comma-separated). */
  labels: string[];
  /** Extra capabilities beyond auto-detected platform/arch (`FW_WORKER_CAPABILITIES`). */
  capabilities: string[];
  logLevel: LogLevel;
  policyFile?: string;
  /** Inline execution policy from the config file's `policy:` (wins over policyFile). */
  inlinePolicy?: Record<string, unknown>;
  /** Server-owned identity name  presented at registration. The token is a
   * secret, resolved in `main` (env `FW_WORKER_TOKEN` or the file's `{ fromEnv/File }`). */
  identityName?: string;
  /** Control-plane base URL for minting provider checkout tokens (`FW_SERVER_URL`,
   * or the file's `server.url` which wins). App keys stay on the server. */
  serverUrl?: string;
  /** Container execution via Docker. */
  docker: DockerConfig;
  /** Container execution via Kubernetes (Docker takes precedence when both are enabled). */
  kubernetes: KubernetesConfig;
}

function toInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Resolve config from environment variables, rooted at `cwd`. */
export function parseWorkerConfig(env: NodeJS.ProcessEnv, cwd: string): WorkerConfig {
  return {
    dataDir: resolve(cwd, env.FW_DATA_DIR ?? ".flowwright"),
    concurrency: toInt(env.FW_WORKERS ?? env.FW_CONCURRENCY, 2),
    labels: (env.FW_WORKER_LABELS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    capabilities: (env.FW_WORKER_CAPABILITIES ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    logLevel: parseLogLevel(env.FW_LOG_LEVEL, "info"),
    ...(env.FW_POLICY_FILE ? { policyFile: resolve(cwd, env.FW_POLICY_FILE) } : {}),
    ...(env.FW_WORKER_NAME ? { identityName: env.FW_WORKER_NAME } : {}),
    ...(env.FW_SERVER_URL ? { serverUrl: env.FW_SERVER_URL } : {}),
    docker: {
      mode: parseDockerMode(env.FW_DOCKER),
      ...(env.FW_DOCKER_USER ? { user: env.FW_DOCKER_USER } : {}),
      ...(env.FW_DOCKER_PULL ? { pull: env.FW_DOCKER_PULL } : {}),
      ...(env.FW_DOCKER_CPUS ? { cpus: env.FW_DOCKER_CPUS } : {}),
      ...(env.FW_DOCKER_MEMORY ? { memory: env.FW_DOCKER_MEMORY } : {}),
      ...(env.FW_DOCKER_NETWORK ? { network: env.FW_DOCKER_NETWORK } : {}),
      ...(env.FW_DOCKER_HOST ? { host: env.FW_DOCKER_HOST } : {}),
      ...(env.FW_DOCKER_CONTEXT ? { context: env.FW_DOCKER_CONTEXT } : {}),
      registries: [],
    },
    kubernetes: {
      mode: env.FW_KUBERNETES === "auto" || env.FW_KUBERNETES === "required" ? env.FW_KUBERNETES : "disabled",
      namespace: env.FW_KUBERNETES_NAMESPACE || "default",
    },
  };
}

/**
 * Merge the worker config file over the env-derived base (the file is
 * authoritative). Worker config is boot-only — changes take effect on restart.
 * `dataDir` is env/flag only (the file lives inside it).
 */
export function mergeWorkerConfigFile(base: WorkerConfig, file: WorkerConfigFile, cwd: string): WorkerConfig {
  const merged: WorkerConfig = { ...base };
  if (file.concurrency !== undefined) merged.concurrency = file.concurrency;
  if (file.labels !== undefined) merged.labels = file.labels;
  if (file.capabilities !== undefined) merged.capabilities = file.capabilities;
  if (file.logLevel !== undefined) merged.logLevel = file.logLevel;
  if (file.policyFile !== undefined) merged.policyFile = resolve(cwd, file.policyFile);
  if (file.policy !== undefined) merged.inlinePolicy = file.policy;
  if (file.identity?.name !== undefined) merged.identityName = file.identity.name;
  if (file.server?.url !== undefined) merged.serverUrl = file.server.url;
  if (file.docker !== undefined) {
    // Fresh object — `merged` shares `base.docker` by reference after the spread.
    const d: DockerConfig = { ...base.docker, registries: [...base.docker.registries] };
    if (file.docker.mode !== undefined) d.mode = file.docker.mode;
    if (file.docker.user !== undefined) d.user = file.docker.user;
    if (file.docker.pull !== undefined) d.pull = file.docker.pull;
    if (file.docker.cpus !== undefined) d.cpus = file.docker.cpus;
    if (file.docker.memory !== undefined) d.memory = file.docker.memory;
    if (file.docker.network !== undefined) d.network = file.docker.network;
    if (file.docker.host !== undefined) d.host = file.docker.host;
    if (file.docker.context !== undefined) d.context = file.docker.context;
    if (file.docker.registries !== undefined) d.registries = file.docker.registries;
    merged.docker = d;
  }
  if (file.kubernetes !== undefined) {
    const k: KubernetesConfig = { ...base.kubernetes };
    // A present block is opt-in: default to auto unless env already opted in.
    k.mode = file.kubernetes.mode ?? (base.kubernetes.mode === "disabled" ? "auto" : base.kubernetes.mode);
    if (file.kubernetes.kubeconfig !== undefined) k.kubeconfig = resolve(cwd, file.kubernetes.kubeconfig);
    if (file.kubernetes.inCluster !== undefined) k.inCluster = file.kubernetes.inCluster;
    if (file.kubernetes.context !== undefined) k.context = file.kubernetes.context;
    if (file.kubernetes.namespace !== undefined) k.namespace = file.kubernetes.namespace;
    if (file.kubernetes.serviceAccount !== undefined) k.serviceAccount = file.kubernetes.serviceAccount;
    if (file.kubernetes.workspace !== undefined) k.workspace = file.kubernetes.workspace;
    if (file.kubernetes.workspaceSize !== undefined) k.workspaceSize = file.kubernetes.workspaceSize;
    if (file.kubernetes.storageClass !== undefined) k.storageClass = file.kubernetes.storageClass;
    if (file.kubernetes.imagePullSecrets !== undefined) k.imagePullSecrets = file.kubernetes.imagePullSecrets;
    if (file.kubernetes.resources !== undefined) {
      const r = file.kubernetes.resources;
      k.resources = {
        ...(r.cpuRequest !== undefined ? { cpuRequest: r.cpuRequest } : {}),
        ...(r.cpuLimit !== undefined ? { cpuLimit: r.cpuLimit } : {}),
        ...(r.memoryRequest !== undefined ? { memoryRequest: r.memoryRequest } : {}),
        ...(r.memoryLimit !== undefined ? { memoryLimit: r.memoryLimit } : {}),
      };
    }
    merged.kubernetes = k;
  }
  return merged;
}
