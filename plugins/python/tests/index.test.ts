import { describe, it, expect } from "vitest";
import { buildExecutionPlan, validateExecutionPlan, pipeline, group, type IRStage } from "@flowwright/core";
import { pythonServicePipeline, pythonStages, type PythonPipelineOptions } from "../src/index.js";

async function plan(opts?: PythonPipelineOptions) {
  return buildExecutionPlan(pythonServicePipeline(opts));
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

describe("pythonServicePipeline — defaults (pip)", () => {
  it("produces install → lint → test, wired by needs, and validates", async () => {
    const p = await plan();
    expect(p.name).toBe("python-service");
    expect(p.stages.map((s) => s.id)).toEqual(["install", "lint", "test"]);
    expect(cmdOf(byId(p.stages, "install"))).toEqual(["pip", "install", "-r", "requirements.txt"]);
    expect(cmdOf(byId(p.stages, "lint"))).toEqual(["ruff", "check", "."]);
    expect(cmdOf(byId(p.stages, "test"))).toEqual(["pytest"]);
    expect(byId(p.stages, "lint").needs).toEqual(["install"]);
    expect(validateExecutionPlan(p).ok).toBe(true);
  });

  it("does not cache for pip (no in-project venv)", async () => {
    expect(byId((await plan()).stages, "install").cacheKeys).toEqual([]);
  });
});

describe("pythonStages — uv", () => {
  it("uses uv sync + uv run and caches the venv", async () => {
    const p = await plan({ packageManager: "uv" });
    expect(cmdOf(byId(p.stages, "install"))).toEqual(["uv", "sync", "--frozen"]);
    expect(cmdOf(byId(p.stages, "lint"))).toEqual(["uv", "run", "ruff", "check", "."]);
    const install = byId(p.stages, "install");
    expect(install.cacheKeys.map((c) => c.op)).toEqual(["restore", "save"]);
    expect(install.cacheKeys[0]?.path).toBe(".venv");
    expect(install.cacheKeys[0]?.key).toMatch(/^uv-deps-[0-9a-f]{16}$/);
  });
});

describe("pythonStages — poetry", () => {
  it("uses poetry run and forces an in-project venv via env", async () => {
    const p = await plan({ packageManager: "poetry" });
    expect(cmdOf(byId(p.stages, "lint"))).toEqual(["poetry", "run", "ruff", "check", "."]);
    expect(byId(p.stages, "install").steps[0]!.env).toMatchObject({ POETRY_VIRTUALENVS_IN_PROJECT: "true" });
    expect(byId(p.stages, "lint").steps[0]!.env).toMatchObject({ POETRY_VIRTUALENVS_IN_PROJECT: "true" });
  });
});

describe("pythonStages — optional stages", () => {
  it("adds format and typecheck and wires build to all checks", async () => {
    const p = await plan({ format: true, typecheck: true, build: true });
    expect(p.stages.map((s) => s.id)).toEqual(["install", "format", "lint", "typecheck", "test", "build"]);
    expect(cmdOf(byId(p.stages, "format"))).toEqual(["ruff", "format", "--check", "."]);
    expect(cmdOf(byId(p.stages, "typecheck"))).toEqual(["mypy", "."]);
    expect(byId(p.stages, "build").needs).toEqual(["format", "lint", "typecheck", "test"]);
  });

  it("build produces the dist artifact", async () => {
    const build = byId((await plan({ build: true })).stages, "build");
    expect(cmdOf(build)).toEqual(["python", "-m", "build"]);
    expect(build.produces).toContain("dist");
  });

  it("runs a custom test command through the shell", async () => {
    const test = byId((await plan({ test: "pytest -q --cov" })).stages, "test");
    expect(test.steps[0]!.shell).toBe(true);
  });
});

describe("pythonStages — publish", () => {
  it("adds a Publish stage after build with a twine token credential (pip)", async () => {
    const p = await plan({ build: true, publish: true });
    const publish = byId(p.stages, "publish");
    expect(publish.needs).toEqual(["build"]);
    expect(publish.steps[0]!.shell).toBe(true); // twine upload dist/* needs a glob
    expect(publish.credentials?.map((c) => ({ id: c.id, type: c.type }))).toEqual([{ id: "pypi-token", type: "secretText" }]);
    expect(publish.credentials?.[0]?.binding).toMatchObject({ kind: "env", name: "TWINE_PASSWORD" });
    expect(validateExecutionPlan(p).ok).toBe(true);
  });

  it("uses uv publish with the uv token env", async () => {
    const publish = byId((await plan({ packageManager: "uv", build: true, publish: { credential: "pypi" } })).stages, "publish");
    expect(cmdOf(publish)).toEqual(["uv", "publish"]);
    expect(publish.credentials?.[0]?.binding).toMatchObject({ kind: "env", name: "UV_PUBLISH_TOKEN" });
  });
});

describe("pythonStages — group() composition", () => {
  it("namespaces a full lifecycle and rewires internal needs", async () => {
    const p = await buildExecutionPlan(
      pipeline({ name: "app", stages: [...group("py", pythonStages({ typecheck: true, build: true, publish: true }))] }),
    );
    expect(p.stages.map((s) => s.id)).toEqual(["py-install", "py-lint", "py-typecheck", "py-test", "py-build", "py-publish"]);
    expect(byId(p.stages, "py-build").needs).toEqual(["py-lint", "py-typecheck", "py-test"]);
    expect(byId(p.stages, "py-publish").needs).toEqual(["py-build"]);
    expect(validateExecutionPlan(p).ok).toBe(true);
  });
});

describe("pythonStages — rejected option combinations", () => {
  it("throws when an option cannot be honored", () => {
    expect(() => pythonStages({ artifactPath: "out" })).toThrow(/artifactPath is set but build is disabled/);
    expect(() => pythonStages({ cache: true, install: false })).toThrow(/cache is enabled but install is disabled/);
    expect(() => pythonStages({ packageManager: "pip", cache: true })).toThrow(/pip has no in-project venv/);
    expect(() => pythonStages({ name: "x" } as never)).toThrow(/name is only used by pythonServicePipeline/);
  });

  it("stays quiet when the clash is only with a default", async () => {
    // The defaults trap: cache defaults to true and build defaults to false, so
    // neither plain pip nor a bare call is a contradiction.
    expect(() => pythonStages({ packageManager: "pip" })).not.toThrow();
    expect(() => pythonStages({})).not.toThrow();
    expect(() => pythonStages({ packageManager: "pip", cache: false })).not.toThrow();

    const p = await buildExecutionPlan(pipeline({ name: "p", stages: pythonStages({ packageManager: "pip" }) }));
    expect(byId(p.stages, "install").cacheKeys).toEqual([]);
  });

  it("pythonServicePipeline still accepts name", async () => {
    const p = await buildExecutionPlan(pythonServicePipeline({ name: "acme" }));
    expect(p.name).toBe("acme");
  });
});
