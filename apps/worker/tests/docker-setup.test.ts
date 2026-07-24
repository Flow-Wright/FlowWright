import { describe, it, expect } from "vitest";
import { setUpDocker } from "../src/docker-setup.js";
import type { DockerConfig } from "../src/config.js";

const cfg = (over: Partial<DockerConfig> = {}): DockerConfig => ({ mode: "auto", registries: [], ...over });
const noop = (): void => {};

describe("setUpDocker", () => {
  it("disabled → no executor, no capability, no probe", () => {
    let probed = false;
    const r = setUpDocker(cfg({ mode: "disabled" }), "/data", {}, noop, () => { probed = true; return true; });
    expect(r).toEqual({ capabilities: [] });
    expect(probed).toBe(false);
  });

  it("auto + no daemon → falls back to host (no executor, no capability, not fatal)", () => {
    const r = setUpDocker(cfg({ mode: "auto" }), "/data", {}, noop, () => false);
    expect(r.executor).toBeUndefined();
    expect(r.capabilities).toEqual([]);
    expect(r.fatal).toBeUndefined();
  });

  it("required + no daemon → fatal", () => {
    const r = setUpDocker(cfg({ mode: "required" }), "/data", {}, noop, () => false);
    expect(r.fatal).toBeDefined();
    expect(r.executor).toBeUndefined();
  });

  it("available → builds an executor and advertises the docker capability", () => {
    const r = setUpDocker(cfg({ mode: "auto", user: "1000:1000" }), "/data", {}, noop, () => true);
    expect(r.executor).toBeDefined();
    expect(r.capabilities).toEqual(["docker"]);
  });

  it("required + a registry whose secret is missing → fatal (fail closed)", () => {
    const r = setUpDocker(
      cfg({ mode: "required", registries: [{ registry: "ghcr.io", username: "bot", password: { fromEnv: "MISSING_TOKEN" } }] }),
      "/data",
      {},
      noop,
      () => true,
    );
    expect(r.fatal).toContain("ghcr.io");
  });
});
