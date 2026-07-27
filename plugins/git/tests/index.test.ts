import { describe, it, expect } from "vitest";
import { buildExecutionPlan, validateExecutionPlan, pipeline, stage, type IRStage, type StageDefinition } from "@flowwright/core";
import { checkout, gitCheckout, gitClone, gitTag, gitPush, checkoutStage } from "../src/index.js";

/** Record a single stage body and return its IR stage. */
async function record(body: () => Promise<void>): Promise<IRStage> {
  const p = await buildExecutionPlan(pipeline({ name: "t", stages: [stage("s", body)] }));
  expect(validateExecutionPlan(p).ok).toBe(true);
  return p.stages[0]!;
}

/** Record a full stage definition and return its IR stage. */
async function recordStage(def: StageDefinition): Promise<IRStage> {
  const p = await buildExecutionPlan(pipeline({ name: "t", stages: [def] }));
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

describe("plugin-git — step helpers", () => {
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

  it("checkout supports submodules and fetchTags", async () => {
    const s = await record(() => checkout("git@x:r.git", { submodules: true, fetchTags: true }));
    expect(cmds(s)).toEqual([
      ["git", "clone", "--recurse-submodules", "--", "git@x:r.git", "."],
      ["git", "-C", ".", "fetch", "--tags"],
    ]);
  });

  it("gitTag creates a lightweight tag, annotated + pushed on request", async () => {
    expect(cmds(await record(() => gitTag("v1.0.0")))).toEqual([["git", "tag", "--", "v1.0.0"]]);
    expect(cmds(await record(() => gitTag("v1.0.0", { message: "release", push: true })))).toEqual([
      ["git", "tag", "-a", "-m", "release", "--", "v1.0.0"],
      ["git", "push", "origin", "refs/tags/v1.0.0"],
    ]);
  });

  it("gitPush pushes current branch, ref, or tags", async () => {
    expect(cmds(await record(() => gitPush()))).toEqual([["git", "push", "origin"]]);
    expect(cmds(await record(() => gitPush({ remote: "upstream", ref: "main", tags: true })))).toEqual([
      ["git", "push", "--tags", "upstream", "main"],
    ]);
  });
});

describe("plugin-git — checkoutStage", () => {
  it("builds a checkout stage with default id", async () => {
    const s = await recordStage(checkoutStage("git@x:r.git", { ref: "main" }));
    expect(s.id).toBe("checkout");
    expect(cmds(s)).toEqual([
      ["git", "clone", "--", "git@x:r.git", "."],
      ["git", "-C", ".", "checkout", "main"],
    ]);
  });

  it("binds an SSH key credential and routes git over it", async () => {
    const s = await recordStage(checkoutStage("git@x:r.git", { credential: "deploy-key" }));
    expect(s.credentials).toEqual([
      { id: "deploy-key", type: "sshPrivateKey", binding: { kind: "sshKey", pathVar: "GIT_SSH_KEY" } },
    ]);
    const step = s.steps[0]!;
    expect(step.env.GIT_SSH_COMMAND).toBe('ssh -i "$GIT_SSH_KEY" -o IdentitiesOnly=yes');
  });

  it("honors id and needs", async () => {
    const dep = stage("Prep", { id: "prep", run: async () => {} });
    const def = checkoutStage("git@x:r.git", { id: "co", needs: ["prep"] });
    const p = await buildExecutionPlan(pipeline({ name: "t", stages: [dep, def] }));
    expect(validateExecutionPlan(p).ok).toBe(true);
    expect(p.stages[1]!.id).toBe("co");
    expect(p.stages[1]!.needs).toEqual(["prep"]);
  });
});

describe("checkoutStage — credential env reaches every step", () => {
  it("routes the ref checkout over the same authenticated transport", async () => {
    const s = await recordStage(checkoutStage("git@x:r.git", { ref: "main", credential: "deploy-key" }));
    const ssh = 'ssh -i "$GIT_SSH_KEY" -o IdentitiesOnly=yes';
    // The clone and the checkout must both carry it — a ref that needs a fetch, or a
    // private submodule, fails without it on the second step.
    expect(s.steps[0]!.env["GIT_SSH_COMMAND"]).toBe(ssh);
    expect(s.steps[1]!.env["GIT_SSH_COMMAND"]).toBe(ssh);
  });
});
