/**
 * Turn the worker's resolved `kubernetes` config into a ready executor + the
 * capability to advertise. Probes the cluster (can we list pods in the
 * namespace?) with an injectable client factory so tests fake it.
 *
 * One precedence rule: Docker wins. When the Docker executor is active the
 * kubernetes block is not started (and `mode: required` is a startup error) —
 * a worker runs container stages on exactly one runtime.
 *
 * Returns `fatal` when `mode: required` can't be satisfied — the host exits.
 */
import { createKubeClient, KubernetesExecutor, type KubeClient } from "@flowwright/executor-k8s";
import type { KubernetesConfig } from "./config.js";

export interface K8sSetup {
  executor?: KubernetesExecutor;
  /** Capabilities to merge into the worker's advertised set (`["kubernetes"]` or `[]`). */
  capabilities: string[];
  /** Set when `mode: required` can't be satisfied; the host logs it and exits. */
  fatal?: string;
}

export async function setUpKubernetes(
  cfg: KubernetesConfig,
  dockerActive: boolean,
  log: (event: string, msg: string) => void,
  makeClient: (cfg: KubernetesConfig) => KubeClient = (c) =>
    createKubeClient({
      namespace: c.namespace,
      ...(c.kubeconfig !== undefined ? { kubeconfig: c.kubeconfig } : {}),
      ...(c.inCluster !== undefined ? { inCluster: c.inCluster } : {}),
      ...(c.context !== undefined ? { context: c.context } : {}),
    }),
): Promise<K8sSetup> {
  if (cfg.mode === "disabled") return { capabilities: [] };

  if (dockerActive) {
    if (cfg.mode === "required") {
      return { capabilities: [], fatal: "kubernetes mode is 'required' but Docker is enabled and takes precedence — set docker.mode: disabled to run container stages on Kubernetes" };
    }
    log("kubernetes", "Docker is enabled and takes precedence — kubernetes executor not started");
    return { capabilities: [] };
  }

  let client: KubeClient;
  try {
    client = makeClient(cfg);
  } catch (err) {
    const msg = `no usable Kubernetes config: ${err instanceof Error ? err.message : String(err)}`;
    if (cfg.mode === "required") return { capabilities: [], fatal: msg };
    log("kubernetes", `${msg} — container stages fall back to host execution`);
    return { capabilities: [] };
  }
  if (!(await client.canListPods())) {
    const msg = `cannot list pods in namespace "${cfg.namespace}"`;
    if (cfg.mode === "required") return { capabilities: [], fatal: `kubernetes mode is 'required' but ${msg}` };
    log("kubernetes", `${msg} — container stages fall back to host execution`);
    return { capabilities: [] };
  }

  const executor = new KubernetesExecutor(client, {
    ...(cfg.serviceAccount !== undefined ? { serviceAccount: cfg.serviceAccount } : {}),
    ...(cfg.workspace !== undefined ? { workspace: cfg.workspace } : {}),
    ...(cfg.workspaceSize !== undefined ? { workspaceSize: cfg.workspaceSize } : {}),
    ...(cfg.storageClass !== undefined ? { storageClass: cfg.storageClass } : {}),
    ...(cfg.imagePullSecrets !== undefined ? { imagePullSecrets: cfg.imagePullSecrets } : {}),
    ...(cfg.resources !== undefined ? { resources: cfg.resources } : {}),
  });
  log("kubernetes", `enabled (namespace=${cfg.namespace}, workspace=${cfg.workspace ?? "pvc"}, storageClass=${cfg.storageClass ?? "cluster-default"}) — advertising the 'kubernetes' capability`);
  return { executor, capabilities: ["kubernetes"] };
}
