import { describe, it, expect } from "vitest";
import { buildExecutionPlan, validateExecutionPlan, pipeline, group, type IRStage } from "@flowwright/core";
import { nodeServicePipeline, nodeStages } from "../src/index.js";

async function plan(opts?: Parameters<typeof nodeServicePipeline>[0]) {
  const p = await buildExecutionPlan(nodeServicePipeline(opts));
  return p;
}

function byId(stages: readonly IRStage[], id: string): IRStage {
  const s = stages.find((x) => x.id === id);
  if (!s) throw new Error(`no stage ${id}`);
  return s;
}

function cmdOf(stage: IRStage): string[] | null {
  const step = stage.steps[0];
  return step && !step.shell && step.cmd !== null ? [...step.cmd] : null;
}

describe("nodeServicePipeline — defaults (pnpm)", () => {
  it("produces install → lint → test → build, wired by needs, and validates", async () => {
    const p = await plan({ packageManager: "pnpm" });
    expect(p.name).toBe("node-service");
    expect(p.stages.map((s) => s.id)).toEqual(["install", "lint", "test", "build"]);

    expect(cmdOf(byId(p.stages, "install"))).toEqual(["pnpm", "install", "--frozen-lockfile"]);
    expect(cmdOf(byId(p.stages, "lint"))).toEqual(["pnpm", "run", "lint"]);
    expect(cmdOf(byId(p.stages, "test"))).toEqual(["pnpm", "run", "test"]);

    expect(byId(p.stages, "lint").needs).toEqual(["install"]);
    expect(byId(p.stages, "build").needs).toEqual(["lint", "test"]);

    expect(validateExecutionPlan(p).ok).toBe(true);
  });

  it("caches node_modules in the install stage by default", async () => {
    const install = byId((await plan()).stages, "install");
    expect(install.cacheKeys.map((c) => c.op)).toEqual(["restore", "save"]);
    expect(install.cacheKeys[0]?.path).toBe("node_modules");
    expect(install.cacheKeys[0]?.key).toMatch(/^pnpm-deps-[0-9a-f]{16}$/);
  });
});

describe("nodeServicePipeline — options", () => {
  it("uses npm ci and the npm lockfile", async () => {
    const install = byId((await plan({ packageManager: "npm" })).stages, "install");
    expect(cmdOf(install)).toEqual(["npm", "ci"]);
    expect(install.cacheKeys[0]?.key).toMatch(/^npm-deps-/);
  });

  it("omits caching when cache:false", async () => {
    const install = byId((await plan({ cache: false })).stages, "install");
    expect(install.cacheKeys).toEqual([]);
  });

  it("adds a typecheck stage when enabled and wires build to it", async () => {
    const p = await plan({ typecheck: true });
    expect(p.stages.map((s) => s.id)).toEqual(["install", "lint", "typecheck", "test", "build"]);
    expect(byId(p.stages, "build").needs).toEqual(["lint", "typecheck", "test"]);
  });

  it("supports disabling stages", async () => {
    const p = await plan({ lint: false, test: false });
    expect(p.stages.map((s) => s.id)).toEqual(["install", "build"]);
    expect(byId(p.stages, "build").needs).toEqual(["install"]);
  });

  it("runs custom commands through the shell", async () => {
    const test = byId((await plan({ test: "vitest run --coverage" })).stages, "test");
    const step = test.steps[0]!;
    expect(step.shell).toBe(true);
    expect(step.shell ? step.raw : null).toBe("vitest run --coverage");
  });

  it("uploads an artifact after build", async () => {
    const build = byId((await plan({ artifactPath: "dist" })).stages, "build");
    expect(build.produces).toContain("dist");
  });

  it("works with no install (checks depend on nothing)", async () => {
    const p = await plan({ install: false, cache: false });
    expect(p.stages.map((s) => s.id)).toEqual(["lint", "test", "build"]);
    expect(byId(p.stages, "lint").needs).toEqual([]);
    expect(validateExecutionPlan(p).ok).toBe(true);
  });
});

describe("nodeStages — composition", () => {
  it("can be spread into a custom pipeline", async () => {
    const def = pipeline({
      name: "custom",
      stages: [...nodeStages({ packageManager: "yarn", lint: false, build: false })],
    });
    const p = await buildExecutionPlan(def);
    expect(p.name).toBe("custom");
    expect(p.stages.map((s) => s.id)).toEqual(["install", "test"]);
    expect(cmdOf(byId(p.stages, "install"))).toEqual(["yarn", "install", "--frozen-lockfile"]);
    expect(validateExecutionPlan(p).ok).toBe(true);
  });
});

describe("nodeStages — Node version", () => {
  it("pins every stage to a container", async () => {
    const p = await plan({ nodeVersion: "22" });
    for (const s of p.stages) expect(s.container).toBe("node:22");
  });

  it("fans the test stage across versions, each in its own container, and build waits on all", async () => {
    const p = await plan({ nodeVersions: ["20", "22"] });
    expect(p.stages.map((s) => s.id)).toEqual(["install", "lint", "test-node-20", "test-node-22", "build"]);
    expect(byId(p.stages, "test-node-20").container).toBe("node:20");
    expect(byId(p.stages, "test-node-22").container).toBe("node:22");
    expect(byId(p.stages, "build").needs).toEqual(["lint", "test-node-20", "test-node-22"]);
    expect(validateExecutionPlan(p).ok).toBe(true);
  });

  it("sanitizes a dotted version into a valid id", async () => {
    const p = await plan({ nodeVersions: ["20.11"] });
    expect(byId(p.stages, "test-node-20-11").container).toBe("node:20.11");
  });
});

describe("nodeStages — format & audit", () => {
  it("adds format and audit stages and gates build on them", async () => {
    const p = await plan({ format: true, audit: true });
    expect(p.stages.map((s) => s.id)).toEqual(["install", "format", "lint", "test", "audit", "build"]);
    expect(cmdOf(byId(p.stages, "format"))).toEqual(["pnpm", "run", "format"]);
    expect(cmdOf(byId(p.stages, "audit"))).toEqual(["pnpm", "audit"]);
    expect(byId(p.stages, "build").needs).toContain("audit");
    expect(validateExecutionPlan(p).ok).toBe(true);
  });

  it("runs a custom audit command through the shell", async () => {
    const audit = byId((await plan({ audit: "npm audit --audit-level=high" })).stages, "audit");
    expect(audit.steps[0]!.shell).toBe(true);
  });
});

describe("nodeStages — publish", () => {
  it("adds a Publish stage after build with a credential and provenance flags", async () => {
    const p = await plan({ publish: { provenance: true, access: "public" } });
    const publish = byId(p.stages, "publish");
    expect(publish.needs).toEqual(["build"]);
    expect(publish.credentials?.map((c) => c.id)).toEqual(["npm-token"]);
    expect(cmdOf(publish)).toEqual(["npm", "publish", "--access", "public", "--provenance"]);
    expect(validateExecutionPlan(p).ok).toBe(true);
  });

  it("uses a custom credential id and needs the checks when build is off", async () => {
    const p = await plan({ build: false, publish: { credential: "gh-npm" } });
    const publish = byId(p.stages, "publish");
    expect(publish.credentials?.map((c) => c.id)).toEqual(["gh-npm"]);
    expect(publish.needs).toEqual(["lint", "test"]);
  });
});

describe("nodeStages — group() composition", () => {
  it("namespaces a full lifecycle and rewires internal needs", async () => {
    const p = await buildExecutionPlan(
      pipeline({ name: "app", stages: [...group("ci", nodeStages({ nodeVersions: ["20", "22"], audit: true, publish: true }))] }),
    );
    expect(p.stages.map((s) => s.id)).toEqual([
      "ci-install",
      "ci-lint",
      "ci-test-node-20",
      "ci-test-node-22",
      "ci-audit",
      "ci-build",
      "ci-publish",
    ]);
    expect(byId(p.stages, "ci-build").needs).toEqual(["ci-lint", "ci-test-node-20", "ci-test-node-22", "ci-audit"]);
    expect(byId(p.stages, "ci-publish").needs).toEqual(["ci-build"]);
    expect(validateExecutionPlan(p).ok).toBe(true);
  });
});

describe("nodeStages — rejected option combinations", () => {
  it("throws when an option cannot be honored", () => {
    expect(() => nodeStages({ artifactPath: "dist", build: false })).toThrow(/artifactPath is set but build is disabled/);
    expect(() => nodeStages({ cache: true, install: false })).toThrow(/cache is enabled but install is disabled/);
    expect(() => nodeStages({ name: "x" } as never)).toThrow(/name is only used by nodeServicePipeline/);
  });

  it("stays quiet when the clash is only with a default", () => {
    // cache defaults to true, so install:false alone is not a contradiction.
    expect(() => nodeStages({ install: false })).not.toThrow();
    expect(() => nodeStages({ cache: false, install: false })).not.toThrow();
    expect(() => nodeStages({ build: false })).not.toThrow();
    expect(() => nodeStages({})).not.toThrow();
  });

  it("nodeServicePipeline still accepts name", async () => {
    const p = await plan({ name: "acme" });
    expect(p.name).toBe("acme");
  });
});
