import { describe, it, expect } from "vitest";
import { buildExecutionPlan, validateExecutionPlan, pipeline, stage, type IRStage } from "@flowwright/core";
import { archiveArtifacts, archiveStage } from "../src/index.js";

async function record(body: () => Promise<void>): Promise<IRStage> {
  const p = await buildExecutionPlan(pipeline({ name: "t", stages: [stage("s", body)] }));
  expect(validateExecutionPlan(p).ok).toBe(true);
  return p.stages[0]!;
}

describe("plugin-artifacts", () => {
  it("archiveArtifacts records one produces entry per path", async () => {
    const s = await record(() => archiveArtifacts(["dist", "coverage/lcov.info"]));
    expect(s.produces).toEqual(["dist", "coverage/lcov.info"]);
  });

  it("accepts a single path", async () => {
    expect((await record(() => archiveArtifacts("dist"))).produces).toEqual(["dist"]);
  });

  it("archiveStage builds a valid collect stage with stage knobs", async () => {
    const dep = stage("Build", { id: "build", run: async () => {} });
    const def = archiveStage("Archive", ["dist"], { id: "archive", needs: ["build"] });
    const p = await buildExecutionPlan(pipeline({ name: "t", stages: [dep, def] }));
    expect(validateExecutionPlan(p).ok).toBe(true);
    const s = p.stages[1]!;
    expect(s.id).toBe("archive");
    expect(s.needs).toEqual(["build"]);
    expect(s.produces).toEqual(["dist"]);
  });
});
