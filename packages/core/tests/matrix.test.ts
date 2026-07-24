import { describe, it, expect } from "vitest";
import { matrix } from "../src/matrix.js";
import { pipeline, stage, buildExecutionPlan } from "../src/pipeline.js";
import { sh } from "../src/sh.js";
import { validateExecutionPlan } from "../src/validate.js";

describe("matrix", () => {
  it("expands into one stage per combination, in declaration order", async () => {
    const stages = matrix("Test", { node: ["20", "22"], os: ["ubuntu", "alpine"] }, async (m) => {
      await sh`echo ${m.node}-${m.os}`;
    });
    expect(stages.length).toBe(4);

    const plan = await buildExecutionPlan(pipeline({ name: "m", stages }));
    expect(plan.stages.map((s) => s.id)).toEqual([
      "test-node-20-os-ubuntu",
      "test-node-20-os-alpine",
      "test-node-22-os-ubuntu",
      "test-node-22-os-alpine",
    ]);
    const first = plan.stages[0]!;
    expect(first.steps[0]!.shell === false ? first.steps[0]!.cmd : null).toEqual(["echo", "20-ubuntu"]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("applies shared options to every generated stage", async () => {
    const stages = matrix("Lint", { rule: ["a", "b"] }, {
      needs: ["install"],
      container: "node:22",
      continueOnError: true,
      run: async () => void (await sh`echo lint`),
    });
    const plan = await buildExecutionPlan(pipeline({ name: "m", stages: [stage("Install", () => {}), ...stages] }));
    const lintA = plan.stages.find((s) => s.id === "lint-rule-a")!;
    expect(lintA.needs).toEqual(["install"]);
    expect(lintA.container).toBe("node:22");
    expect(lintA.continueOnError).toBe(true);
  });

  it("yields a single stage for no dimensions", () => {
    const stages = matrix("Solo", {}, async () => {});
    expect(stages.length).toBe(1);
    expect(stages[0]!.name).toBe("Solo");
  });

  it("yields no stages when a dimension is empty", () => {
    expect(matrix("X", { v: [] }, async () => {})).toEqual([]);
  });
});
