import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { mergeWorkerConfigFile, parseWorkerConfig } from "../src/config.js";

describe("parseWorkerConfig", () => {
  it("applies defaults from an empty environment", () => {
    const cfg = parseWorkerConfig({}, "/srv");
    expect(cfg).toEqual({
      dataDir: resolve("/srv", ".flowwright"),
      concurrency: 2,
      labels: [],
      capabilities: [],
      logLevel: "info",
      docker: { mode: "auto", registries: [] },
      kubernetes: { mode: "disabled", namespace: "default" },
    });
  });

  it("kubernetes is opt-in: disabled by default, enabled via FW_KUBERNETES", () => {
    expect(parseWorkerConfig({}, "/srv").kubernetes.mode).toBe("disabled");
    expect(parseWorkerConfig({ FW_KUBERNETES: "auto" }, "/srv").kubernetes.mode).toBe("auto");
    expect(parseWorkerConfig({ FW_KUBERNETES: "required", FW_KUBERNETES_NAMESPACE: "ci" }, "/srv").kubernetes).toEqual({ mode: "required", namespace: "ci" });
  });

  it("reads docker mode/user/pull from the environment (default mode auto)", () => {
    expect(parseWorkerConfig({}, "/srv").docker).toEqual({ mode: "auto", registries: [] });
    expect(parseWorkerConfig({ FW_DOCKER: "disabled" }, "/srv").docker.mode).toBe("disabled");
    expect(parseWorkerConfig({ FW_DOCKER: "required" }, "/srv").docker.mode).toBe("required");
    expect(parseWorkerConfig({ FW_DOCKER: "nonsense" }, "/srv").docker.mode).toBe("auto");
    expect(parseWorkerConfig({ FW_DOCKER_USER: "1000:1000", FW_DOCKER_PULL: "always" }, "/srv").docker).toMatchObject({ user: "1000:1000", pull: "always" });
  });

  it("reads docker resource limits + remote target from the environment", () => {
    const d = parseWorkerConfig({ FW_DOCKER_CPUS: "2", FW_DOCKER_MEMORY: "512m", FW_DOCKER_NETWORK: "isolated", FW_DOCKER_HOST: "tcp://remote:2376" }, "/srv").docker;
    expect(d).toMatchObject({ cpus: "2", memory: "512m", network: "isolated", host: "tcp://remote:2376" });
  });

  it("reads data dir, concurrency, labels, policy file and log level", () => {
    const cfg = parseWorkerConfig(
      { FW_DATA_DIR: "/data", FW_WORKERS: "4", FW_WORKER_LABELS: "linux, gpu ,arm64", FW_POLICY_FILE: "policy.json", FW_LOG_LEVEL: "debug" },
      "/srv",
    );
    expect(cfg).toMatchObject({
      dataDir: "/data",
      concurrency: 4,
      labels: ["linux", "gpu", "arm64"],
      policyFile: resolve("/srv", "policy.json"),
      logLevel: "debug",
    });
  });

  it("accepts FW_CONCURRENCY as an alias and falls back on invalid values", () => {
    expect(parseWorkerConfig({ FW_CONCURRENCY: "3" }, "/srv").concurrency).toBe(3);
    expect(parseWorkerConfig({ FW_WORKERS: "nope" }, "/srv").concurrency).toBe(2);
    expect(parseWorkerConfig({ FW_LOG_LEVEL: "loud" }, "/srv").logLevel).toBe("info");
  });

  it("prefers FW_WORKERS over FW_CONCURRENCY", () => {
    expect(parseWorkerConfig({ FW_WORKERS: "1", FW_CONCURRENCY: "9" }, "/srv").concurrency).toBe(1);
  });
});

describe("mergeWorkerConfigFile", () => {
  const base = parseWorkerConfig({ FW_DATA_DIR: "/data", FW_WORKERS: "2" }, "/srv");

  it("overrides env with file values (file is authoritative)", () => {
    const merged = mergeWorkerConfigFile(base, { concurrency: 8, labels: ["docker"], logLevel: "debug" }, "/srv");
    expect(merged).toMatchObject({ dataDir: "/data", concurrency: 8, labels: ["docker"], logLevel: "debug" });
  });

  it("carries an inline policy and resolves a policyFile against cwd", () => {
    expect(mergeWorkerConfigFile(base, { policy: { maxStages: 5 } }, "/srv").inlinePolicy).toEqual({ maxStages: 5 });
    expect(mergeWorkerConfigFile(base, { policyFile: "p.json" }, "/srv").policyFile).toBe(resolve("/srv", "p.json"));
  });

  it("leaves env values untouched for keys the file omits", () => {
    expect(mergeWorkerConfigFile(base, {}, "/srv")).toEqual(base);
  });

  it("merges the docker block (file authoritative) without mutating the base", () => {
    const merged = mergeWorkerConfigFile(base, { docker: { mode: "required", user: "root", pull: "always", registries: [{ registry: "ghcr.io", username: "bot", password: { fromEnv: "GHCR_TOKEN" } }] } }, "/srv");
    expect(merged.docker).toEqual({ mode: "required", user: "root", pull: "always", registries: [{ registry: "ghcr.io", username: "bot", password: { fromEnv: "GHCR_TOKEN" } }] });
    // the base is untouched (fresh docker object, not a shared reference)
    expect(base.docker).toEqual({ mode: "auto", registries: [] });
  });

  it("a kubernetes block opts in (mode defaults to auto) and merges its fields", () => {
    const merged = mergeWorkerConfigFile(
      base,
      { kubernetes: { namespace: "ci", workspace: "emptyDir", workspaceSize: "20Gi", storageClass: "rwx", imagePullSecrets: ["regcred"], resources: { cpuLimit: "2" } } },
      "/srv",
    );
    expect(merged.kubernetes).toEqual({ mode: "auto", namespace: "ci", workspace: "emptyDir", workspaceSize: "20Gi", storageClass: "rwx", imagePullSecrets: ["regcred"], resources: { cpuLimit: "2" } });
    expect(mergeWorkerConfigFile(base, { kubernetes: { mode: "disabled" } }, "/srv").kubernetes.mode).toBe("disabled");
    // the base is untouched
    expect(base.kubernetes).toEqual({ mode: "disabled", namespace: "default" });
  });
});
