import { describe, it, expect } from "vitest";
import type { KubeClient } from "@flowwright/executor-k8s";
import { setUpKubernetes } from "../src/k8s-setup.js";
import type { KubernetesConfig } from "../src/config.js";

const cfg = (over: Partial<KubernetesConfig> = {}): KubernetesConfig => ({ mode: "auto", namespace: "default", ...over });
const noop = (): void => {};
const client = (canList: boolean): KubeClient => ({ canListPods: async () => canList }) as unknown as KubeClient;

describe("setUpKubernetes", () => {
  it("disabled → no executor, no capability, no probe", async () => {
    let probed = false;
    const r = await setUpKubernetes(cfg({ mode: "disabled" }), false, noop, () => {
      probed = true;
      return client(true);
    });
    expect(r).toEqual({ capabilities: [] });
    expect(probed).toBe(false);
  });

  it("docker active → not started (docker takes precedence)", async () => {
    const r = await setUpKubernetes(cfg(), true, noop, () => client(true));
    expect(r.executor).toBeUndefined();
    expect(r.capabilities).toEqual([]);
    expect(r.fatal).toBeUndefined();
  });

  it("docker active + required → fatal (one runtime per worker)", async () => {
    const r = await setUpKubernetes(cfg({ mode: "required" }), true, noop, () => client(true));
    expect(r.fatal).toContain("Docker");
  });

  it("auto + unreachable cluster → falls back to host (not fatal)", async () => {
    const r = await setUpKubernetes(cfg(), false, noop, () => client(false));
    expect(r.executor).toBeUndefined();
    expect(r.capabilities).toEqual([]);
    expect(r.fatal).toBeUndefined();
  });

  it("required + unreachable cluster → fatal", async () => {
    const r = await setUpKubernetes(cfg({ mode: "required" }), false, noop, () => client(false));
    expect(r.fatal).toContain("cannot list pods");
  });

  it("reachable → builds an executor and advertises the kubernetes capability", async () => {
    const r = await setUpKubernetes(cfg({ storageClass: "rwx" }), false, noop, () => client(true));
    expect(r.executor).toBeDefined();
    expect(r.capabilities).toEqual(["kubernetes"]);
  });
});
