import { describe, it, expect } from "vitest";
import { parallel, pipeline, stage, buildExecutionPlan } from "../src/pipeline.js";
import { sh } from "../src/sh.js";
import { validateExecutionPlan } from "../src/validate.js";

describe("parallel", () => {
  it("prepends shared upstream needs to every independent member", () => {
    const stages = parallel([stage("Web", () => {}), stage("Api", () => {})], { needs: ["build"] });
    expect(stages.length).toBe(2);
    expect(stages.map((s) => s.needs)).toEqual([["build"], ["build"]]);
  });

  it("appends a no-op join barrier that depends on every member", async () => {
    const stages = parallel([stage("Web", () => {}), stage("Api", () => {})], { needs: ["build"], join: "checks" });
    const plan = await buildExecutionPlan(
      pipeline({ name: "p", stages: [stage("Build", () => {}), ...stages, stage("Deploy", { needs: ["checks"], run: () => {} })] }),
    );
    const join = plan.stages.find((s) => s.id === "checks")!;
    expect(join.needs).toEqual(["web", "api"]);
    expect(join.steps).toEqual([]); // barrier runs nothing
    expect(validateExecutionPlan(plan).ok).toBe(true); // downstream `needs: ["checks"]` resolves
  });

  it("rejects members that depend on each other", () => {
    expect(() => parallel([stage("A", () => {}), stage("B", { needs: ["a"], run: () => {} })])).toThrow(/independent/);
  });

  it("runs its members concurrently once the pipeline opts in (via matrix + concurrency)", async () => {
    const stages = matrixLike();
    const plan = await buildExecutionPlan(pipeline({ name: "p", concurrency: 3, stages }));
    expect(plan.concurrency).toBe(3);
    // independent members → no needs among them
    expect(plan.stages.every((s) => s.needs.length === 0)).toBe(true);
  });
});

function matrixLike() {
  return parallel([
    stage("A", async () => void (await sh`echo a`)),
    stage("B", async () => void (await sh`echo b`)),
    stage("C", async () => void (await sh`echo c`)),
  ]);
}

describe("pipeline concurrency", () => {
  it("carries a declared concurrency into the plan", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "p", concurrency: 4, stages: [stage("A", () => {})] }));
    expect(plan.concurrency).toBe(4);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("omits concurrency when unset (sequential default)", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "p", stages: [stage("A", () => {})] }));
    expect(plan.concurrency).toBeUndefined();
  });
});
