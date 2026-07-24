import { describe, it, expect } from "vitest";
import { buildExecutionPlan, validateExecutionPlan, pipeline, stage, type IRStage } from "@flowwright/core";
import { cleanWs, deleteDir, checkout, gitCheckout, gitClone } from "../src/index.js";

/** Record a single stage body and return its IR stage. */
async function record(body: () => Promise<void>): Promise<IRStage> {
  const p = await buildExecutionPlan(pipeline({ name: "t", stages: [stage("s", body)] }));
  expect(validateExecutionPlan(p).ok).toBe(true);
  return p.stages[0]!;
}

/** argv of an exec (no-shell) step. */
function cmds(s: IRStage): (readonly string[])[] {
  return s.steps.map((step) => {
    if (step.shell || step.cmd === null) throw new Error("expected an exec step");
    return step.cmd;
  });
}

describe("plugin-std — pure sh wrappers", () => {
  it("cleanWs empties the workspace with no shell", async () => {
    expect(cmds(await record(cleanWs))).toEqual([["find", ".", "-mindepth", "1", "-delete"]]);
  });

  it("deleteDir removes a path with -- guard", async () => {
    expect(cmds(await record(() => deleteDir("dist")))).toEqual([["rm", "-rf", "--", "dist"]]);
  });

  it("gitCheckout / gitClone emit git argv", async () => {
    expect(cmds(await record(() => gitCheckout("main")))).toEqual([["git", "checkout", "main"]]);
    expect(cmds(await record(() => gitClone("git@x:r.git", "r")))).toEqual([["git", "clone", "--", "git@x:r.git", "r"]]);
  });

  it("checkout clones then checks out the ref", async () => {
    const s = await record(() => checkout("git@x:r.git", { ref: "v1", dir: "r", depth: 1 }));
    expect(cmds(s)).toEqual([
      ["git", "clone", "--depth", "1", "--", "git@x:r.git", "r"],
      ["git", "-C", "r", "checkout", "v1"],
    ]);
  });

  it("checkout with no opts is a single full clone into .", async () => {
    expect(cmds(await record(() => checkout("git@x:r.git")))).toEqual([["git", "clone", "--", "git@x:r.git", "."]]);
  });
});
