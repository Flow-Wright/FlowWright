import { describe, it, expect } from "vitest";
import { group, stage, pipeline, buildExecutionPlan, validateExecutionPlan } from "../src/index.js";

const build = stage("Build", () => {});
const push = stage("Push", { needs: ["build"], run: () => {} });

describe("group — stage namespacing", () => {
  it("prefixes ids and rewrites internal needs", () => {
    const g = group("docker", [build, push]);
    expect(g.map((s) => s.id)).toEqual(["docker-build", "docker-push"]);
    expect(g[1]!.needs).toEqual(["docker-build"]);
  });

  it("leaves needs pointing outside the group untouched", () => {
    const g = group("ci", [stage("Test", { needs: ["install"], run: () => {} })]);
    expect(g[0]!.id).toBe("ci-test");
    expect(g[0]!.needs).toEqual(["install"]);
  });

  it("honors an explicit id as the base", () => {
    const g = group("x", [stage("Whatever", { id: "custom", run: () => {} })]);
    expect(g[0]!.id).toBe("x-custom");
  });

  it("composes two groups into one valid plan without collision", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "app",
        stages: [...group("a", [stage("Build", () => {})]), ...group("b", [stage("Build", () => {})])],
      }),
    );
    expect(plan.stages.map((s) => s.id)).toEqual(["a-build", "b-build"]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("rejects an invalid prefix", () => {
    expect(() => group("Bad Prefix", [build])).toThrow(/invalid group prefix/);
  });
});
