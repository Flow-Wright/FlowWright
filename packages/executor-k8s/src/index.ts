/**
 * @flowwright/executor-k8s — the Kubernetes `StepExecutor`: one Pod per
 * container stage, run over the same execution-plan IR as the local and Docker
 * executors. All cluster calls go through the `KubeClient` seam.
 */
export {
  KubernetesExecutor,
  buildPodSpec,
  buildExecCommand,
  k8sName,
  type KubernetesExecutorOptions,
  type PodResources,
  type StagePodOptions,
} from "./kubernetes-executor.js";
export { createKubeClient, exitCodeFromStatus, type ExecOptions, type KubeClient, type KubeClientConfig, type PodManifest, type PodStatus } from "./kube-client.js";
