import { describe, it, expect } from "vitest";
import { buildExecutionPlan, pipeline, stage, group, validateExecutionPlan, type IRStage } from "@flowwright/core";
import { dockerStages, dockerBuild } from "../src/index.js";

function cmd(s: IRStage): string[] | null {
  const step = s.steps[0];
  return step && !step.shell && step.cmd !== null ? [...step.cmd] : null;
}

function byId(stages: readonly IRStage[], id: string): IRStage {
  const s = stages.find((x) => x.id === id);
  if (!s) throw new Error(`no stage ${id}`);
  return s;
}

describe("dockerStages", () => {
  it("builds a docker build command with tag, dockerfile and build args", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "d", stages: dockerStages({ image: "acme/api", tag: "v1", buildArgs: { NODE_ENV: "production" } }) }),
    );
    expect(plan.stages.map((s) => s.id)).toEqual(["docker-build"]);
    expect(cmd(plan.stages[0]!)).toEqual([
      "docker", "build", "-t", "acme/api:v1", "-f", "Dockerfile", "--build-arg", "NODE_ENV=production", ".",
    ]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("adds a push stage wired to build when push:true", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: dockerStages({ image: "acme/api", push: true }) }));
    expect(plan.stages.map((s) => s.id)).toEqual(["docker-build", "docker-push"]);
    expect(plan.stages[1]!.needs).toEqual(["docker-build"]);
    expect(cmd(plan.stages[1]!)).toEqual(["docker", "push", "acme/api:latest"]);
  });

  it("defaults tag to latest and context to .", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: dockerStages({ image: "x" }) }));
    expect(cmd(plan.stages[0]!)).toEqual(["docker", "build", "-t", "x:latest", "-f", "Dockerfile", "."]);
  });

  it("dockerBuild returns just the build stage", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: [dockerBuild({ image: "x" })] }));
    expect(plan.stages.map((s) => s.id)).toEqual(["docker-build"]);
  });

  it("dockerBuild rejects push/login instead of silently dropping them", () => {
    expect(() => dockerBuild({ image: "x", push: true } as never)).toThrow(/push\/login are not supported/);
    expect(() => dockerBuild({ image: "x", login: true } as never)).toThrow(/push\/login are not supported/);
  });

  it("dockerBuild still loads a buildx image locally", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: [dockerBuild({ image: "x", buildx: true })] }));
    expect(cmd(plan.stages[0]!)).toContain("--load");
  });

  it("gives the login stage the caller's needs so it cannot race them", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "d",
        stages: [stage("Install", () => {}), ...dockerStages({ image: "x", login: true, needs: ["install"] })],
      }),
    );
    expect(plan.stages.find((s) => s.id === "docker-login")!.needs).toEqual(["install"]);
    expect(plan.stages.find((s) => s.id === "docker-build")!.needs).toEqual(["docker-login"]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("respects custom needs on the build stage", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "d", stages: [stage("Install", () => {}), ...dockerStages({ image: "x", needs: ["install"] })] }),
    );
    expect(plan.stages.find((s) => s.id === "docker-build")!.needs).toEqual(["install"]);
  });

  it("adds labels to the build command", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: dockerStages({ image: "x", labels: { team: "api" } }) }));
    expect(cmd(byId(plan.stages, "docker-build"))).toEqual(["docker", "build", "-t", "x:latest", "-f", "Dockerfile", "--label", "team=api", "."]);
  });
});

describe("dockerStages — login", () => {
  it("adds a login stage the build depends on, with a usernamePassword credential", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: dockerStages({ image: "x", login: { registry: "ghcr.io" } }) }));
    expect(plan.stages.map((s) => s.id)).toEqual(["docker-login", "docker-build"]);
    const login = byId(plan.stages, "docker-login");
    expect(login.steps[0]!.shell).toBe(true);
    expect(login.credentials?.map((c) => ({ id: c.id, type: c.type }))).toEqual([{ id: "docker-registry", type: "usernamePassword" }]);
    expect(byId(plan.stages, "docker-build").needs).toEqual(["docker-login"]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("honors a custom credential id", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: dockerStages({ image: "x", login: { credential: "ghcr" } }) }));
    expect(byId(plan.stages, "docker-login").credentials?.[0]?.id).toBe("ghcr");
  });
});

describe("dockerStages — buildx & platforms", () => {
  it("uses buildx with --push for a multi-platform build and emits no separate push stage", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "d", stages: dockerStages({ image: "x", platforms: ["linux/amd64", "linux/arm64"], push: true }) }),
    );
    expect(plan.stages.map((s) => s.id)).toEqual(["docker-build"]);
    expect(cmd(byId(plan.stages, "docker-build"))).toEqual([
      "docker", "buildx", "build", "-t", "x:latest", "-f", "Dockerfile", "--platform", "linux/amd64,linux/arm64", "--push", ".",
    ]);
  });

  it("uses --load for a buildx build that isn't pushed", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: dockerStages({ image: "x", buildx: true }) }));
    expect(cmd(byId(plan.stages, "docker-build"))).toContain("--load");
  });
});

describe("dockerStages — digest", () => {
  it("writes --iidfile and uploads it as an artifact", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: dockerStages({ image: "x", digest: true }) }));
    const build = byId(plan.stages, "docker-build");
    expect(cmd(build)).toContain("--iidfile");
    expect(cmd(build)).toContain("image.digest");
    expect(build.produces).toContain("image.digest");
  });
});

describe("dockerStages — group() composition", () => {
  it("namespaces ids and rewires needs", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "d", stages: [...group("img", dockerStages({ image: "x", login: true, push: true }))] }),
    );
    expect(plan.stages.map((s) => s.id)).toEqual(["img-docker-login", "img-docker-build", "img-docker-push"]);
    expect(byId(plan.stages, "img-docker-build").needs).toEqual(["img-docker-login"]);
    expect(byId(plan.stages, "img-docker-push").needs).toEqual(["img-docker-build"]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });
});

describe("dockerStages — target, pull, cache, extra tags", () => {
  it("passes --target and --pull", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "d", stages: dockerStages({ image: "x", target: "runtime", pull: true }) }));
    const argv = cmd(byId(plan.stages, "docker-build"))!;
    expect(argv).toContain("--pull");
    expect(argv.slice(argv.indexOf("--target"), argv.indexOf("--target") + 2)).toEqual(["--target", "runtime"]);
  });

  it("cacheFrom/cacheTo imply buildx and emit cache flags", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "d", stages: dockerStages({ image: "x", cacheFrom: "type=registry,ref=x:cache", cacheTo: "type=inline" }) }),
    );
    const argv = cmd(byId(plan.stages, "docker-build"))!;
    expect(argv.slice(0, 3)).toEqual(["docker", "buildx", "build"]);
    expect(argv).toContain("--cache-from");
    expect(argv).toContain("--cache-to");
  });

  it("extraTags add -t refs and are pushed on classic builds", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "d", stages: dockerStages({ image: "x", tag: "1.0", extraTags: ["latest"], push: true }) }),
    );
    const build = cmd(byId(plan.stages, "docker-build"))!;
    expect(build.filter((a) => a === "-t").length).toBe(2);
    expect(build).toContain("x:latest");
    const push = byId(plan.stages, "docker-push");
    expect(push.steps.map((s) => s.cmd)).toEqual([
      ["docker", "push", "x:1.0"],
      ["docker", "push", "x:latest"],
    ]);
  });
});
