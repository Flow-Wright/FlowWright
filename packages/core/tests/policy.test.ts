import { describe, it, expect } from "vitest";
import { evaluatePolicy, evaluateRoutingPolicy, validateProjectRouting } from "../src/policy.js";
import { pipeline, stage, buildExecutionPlan } from "../src/pipeline.js";
import { sh } from "../src/sh.js";

async function plan() {
  return buildExecutionPlan(
    pipeline({
      name: "p",
      stages: [
        stage("Install", async () => void (await sh`pnpm install`)),
        stage("Test", { needs: ["install"], run: async () => void (await sh`pnpm test`) }),
        stage("Deploy", { needs: ["test"], container: "node:22", run: async () => void (await sh.raw("scp dist prod:/srv")) }),
      ],
    }),
  );
}

describe("evaluatePolicy", () => {
  it("passes when all rules are satisfied", async () => {
    const r = evaluatePolicy(await plan(), { requireStages: ["Test"], allowedContainers: ["node:22"] });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it("flags a missing required stage", async () => {
    const r = evaluatePolicy(await plan(), { requireStages: ["security-scan"] });
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ rule: "requireStages" });
  });

  it("flags a forbidden stage and forbidden command", async () => {
    const r = evaluatePolicy(await plan(), { forbidStages: ["deploy"], forbidCommands: ["scp"] });
    expect(r.violations.map((v) => v.rule)).toEqual(expect.arrayContaining(["forbidStages", "forbidCommands"]));
  });

  it("flags raw shell when forbidden", async () => {
    const r = evaluatePolicy(await plan(), { forbidShell: true });
    expect(r.violations.some((v) => v.rule === "forbidShell" && v.stageId === "deploy")).toBe(true);
  });

  it("flags a disallowed container", async () => {
    const r = evaluatePolicy(await plan(), { allowedContainers: ["node:20"] });
    expect(r.violations.some((v) => v.rule === "allowedContainers")).toBe(true);
  });

  it("requires digest-pinned images when the policy is set", async () => {
    // The fixture's Deploy stage uses the mutable tag `node:22` → flagged.
    const bad = evaluatePolicy(await plan(), { requireDigestPinnedImages: true });
    expect(bad.violations.some((v) => v.rule === "requireDigestPinnedImages")).toBe(true);
    // A digest-pinned image passes.
    const pinned = await buildExecutionPlan(
      pipeline({ name: "p", stages: [stage("Build", { container: "node:22@sha256:" + "a".repeat(64), run: async () => void (await sh`echo hi`) })] }),
    );
    expect(evaluatePolicy(pinned, { requireDigestPinnedImages: true }).ok).toBe(true);
  });

  it("applies container rules to service (sidecar) images too", async () => {
    const withService = await buildExecutionPlan(
      pipeline({
        name: "p",
        stages: [stage("Test", { container: "node:22@sha256:" + "a".repeat(64), services: [{ name: "db", image: "postgres:16" }], run: async () => void (await sh`echo hi`) })],
      }),
    );
    const pinned = evaluatePolicy(withService, { requireDigestPinnedImages: true });
    expect(pinned.violations.some((v) => v.rule === "requireDigestPinnedImages" && v.message.includes("postgres:16"))).toBe(true);
    const allowed = evaluatePolicy(withService, { allowedContainers: ["node:22@sha256:" + "a".repeat(64)] });
    expect(allowed.violations.some((v) => v.rule === "allowedContainers" && v.message.includes("postgres:16"))).toBe(true);
  });
});

describe("validateProjectRouting (config-time)", () => {
  const routing = (requiredLabels: string[] = [], requiredCapabilities: string[] = []) => ({ requiredLabels, requiredCapabilities });

  it("rejects a required label outside the allowed set", () => {
    const r = validateProjectRouting(routing(["prod"]), { allowedLabels: ["linux", "staging"] });
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ rule: "allowedLabels" });
  });

  it("rejects a required capability outside the allowed set", () => {
    const r = validateProjectRouting(routing([], ["gpu"]), { allowedCapabilities: ["docker"] });
    expect(r.violations.some((v) => v.rule === "allowedCapabilities")).toBe(true);
  });

  it("enforces required labels", () => {
    const r = validateProjectRouting(routing(["gpu"]), { requireLabels: ["linux"] });
    expect(r.violations.some((v) => v.rule === "requireLabels")).toBe(true);
    expect(validateProjectRouting(routing(["gpu", "linux"]), { requireLabels: ["linux"] }).ok).toBe(true);
  });

  it("passes within the allowed set", () => {
    expect(validateProjectRouting(routing(["staging"], ["docker"]), { allowedLabels: ["staging"], allowedCapabilities: ["docker"] }).ok).toBe(true);
  });
});

describe("evaluateRoutingPolicy (run-time)", () => {
  // Default to a server-trusted worker carrying the prod label so the branch/tag
  // Tests below isolate that gate; the worker-trust gate is exercised separately.
  const ctx = (over: Partial<Parameters<typeof evaluateRoutingPolicy>[0]> = {}) => ({
    requiredLabels: [] as string[],
    requiredCapabilities: [] as string[],
    hasContainerStages: false,
    workerTrusted: true,
    workerTrustedLabels: ["prod", "staging"],
    ...over,
  });

  it("requires a container-runtime capability (docker or kubernetes) for container plans", () => {
    const bad = evaluateRoutingPolicy(ctx({ hasContainerStages: true }), { requireDockerForContainers: true });
    expect(bad.violations.some((v) => v.rule === "requireDockerForContainers")).toBe(true);
    const docker = evaluateRoutingPolicy(ctx({ hasContainerStages: true, requiredCapabilities: ["docker"] }), { requireDockerForContainers: true });
    expect(docker.ok).toBe(true);
    const k8s = evaluateRoutingPolicy(ctx({ hasContainerStages: true, requiredCapabilities: ["kubernetes"] }), { requireDockerForContainers: true });
    expect(k8s.ok).toBe(true);
  });

  it("restricts production routing to allowed branches", () => {
    const policy = { productionLabels: ["prod"], productionBranches: ["main"] };
    expect(evaluateRoutingPolicy(ctx({ requiredLabels: ["prod"], branch: "feature" }), policy).violations.some((v) => v.rule === "productionBranches")).toBe(true);
    expect(evaluateRoutingPolicy(ctx({ requiredLabels: ["prod"], branch: "main" }), policy).ok).toBe(true);
    // A non-production run is unaffected.
    expect(evaluateRoutingPolicy(ctx({ requiredLabels: ["staging"], branch: "feature" }), policy).ok).toBe(true);
  });

  it("allows production routing via a matching tag glob", () => {
    const policy = { productionLabels: ["prod"], productionTags: ["v*"] };
    expect(evaluateRoutingPolicy(ctx({ requiredLabels: ["prod"], tag: "v1.2.3" }), policy).ok).toBe(true);
    expect(evaluateRoutingPolicy(ctx({ requiredLabels: ["prod"], tag: "nightly" }), policy).ok).toBe(false);
  });

  it("also enforces the config-time allowed/required rules at run time", () => {
    expect(evaluateRoutingPolicy(ctx({ requiredLabels: ["prod"] }), { allowedLabels: ["staging"] }).violations.some((v) => v.rule === "allowedLabels")).toBe(true);
  });

  describe("worker trust", () => {
    const policy = { productionLabels: ["prod"], productionBranches: ["main"] };

    it("blocks a production run on an untrusted worker", () => {
      const r = evaluateRoutingPolicy(ctx({ requiredLabels: ["prod"], branch: "main", workerTrusted: false, workerTrustedLabels: [] }), policy);
      expect(r.ok).toBe(false);
      expect(r.violations.some((v) => v.rule === "workerTrust")).toBe(true);
    });

    it("blocks a production run when the worker isn't server-trusted for the prod label", () => {
      // Authenticated worker, but its identity isn't granted the `prod` label —
      // a self-asserted `prod` would land here too (it's never in trustedLabels).
      const r = evaluateRoutingPolicy(ctx({ requiredLabels: ["prod"], branch: "main", workerTrusted: true, workerTrustedLabels: ["staging"] }), policy);
      expect(r.ok).toBe(false);
      expect(r.violations.some((v) => v.rule === "workerTrust")).toBe(true);
    });

    it("allows a production run on a worker server-trusted for the prod label", () => {
      const r = evaluateRoutingPolicy(ctx({ requiredLabels: ["prod"], branch: "main", workerTrusted: true, workerTrustedLabels: ["prod"] }), policy);
      expect(r.ok).toBe(true);
    });

    it("leaves non-production runs unaffected by trust", () => {
      const r = evaluateRoutingPolicy(ctx({ requiredLabels: ["staging"], workerTrusted: false, workerTrustedLabels: [] }), policy);
      expect(r.ok).toBe(true);
    });
  });
});
