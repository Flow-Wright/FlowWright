import { describe, it, expect } from "vitest";
import {
  buildExecutionPlan,
  validateExecutionPlan,
  pipeline,
  stage,
  sh,
  file,
  stash,
  unstash,
  isWriteStep,
} from "../src/index.js";

describe("file.write recording", () => {
  it("records an ordered write step, interleaved with sh, and validates", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "p",
        stages: [
          stage("gen", async () => {
            await file.write("out/version.txt", "1.2.3", { mode: 0o644 });
            await sh(["cat", "out/version.txt"]);
          }),
        ],
      }),
    );
    const [w, cat] = plan.stages[0]!.steps;
    expect(isWriteStep(w!)).toBe(true);
    if (!isWriteStep(w!)) throw new Error("unreachable");
    expect(w.write).toEqual({ path: "out/version.txt", content: "1.2.3", mode: 0o644 });
    expect(cat!.shell).toBe(false);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });
});

describe("stash / unstash recording", () => {
  it("records stage-boundary stash ops and validates", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "p",
        stages: [
          stage("build", async () => {
            await sh(["make"]);
            await stash("dist", { includes: ["dist/**"], excludes: ["dist/tmp/**"] });
          }),
          stage("deploy", {
            needs: ["build"],
            run: async () => {
              await unstash("dist");
              await sh(["deploy"]);
            },
          }),
        ],
      }),
    );
    expect(plan.stages[0]!.stashes).toEqual([{ op: "stash", name: "dist", includes: ["dist/**"], excludes: ["dist/tmp/**"] }]);
    expect(plan.stages[1]!.stashes).toEqual([{ op: "unstash", name: "dist" }]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("omits the stashes field when a stage declares none (byte-stability)", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "p", stages: [stage("s", async () => { await sh(["x"]); })] }));
    expect("stashes" in plan.stages[0]!).toBe(false);
  });
});

describe("post lifecycle recording", () => {
  it("records post handlers as synthetic out-of-DAG stages and validates", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "p",
        stages: [stage("build", async () => { await sh(["make"]); })],
        post: {
          always: async () => { await sh(["find", ".", "-mindepth", "1", "-delete"]); },
          failure: async () => { await sh(["notify", "fail"]); },
        },
      }),
    );
    expect(plan.post?.always?.id).toBe("post-always");
    expect(plan.post?.always?.needs).toEqual([]);
    expect(plan.post?.failure?.id).toBe("post-failure");
    expect(plan.post?.success).toBeUndefined();
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("omits post entirely when no handlers are declared", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "p", stages: [stage("s", async () => { await sh(["x"]); })] }));
    expect(plan.post).toBeUndefined();
  });

  it("rejects a post handler that declares needs", () => {
    const bad = {
      version: 2,
      name: "p",
      stages: [],
      post: {
        always: { id: "post-always", name: "post-always", needs: ["build"], when: { kind: "always" }, timeout: null, continueOnError: false, retries: 0, steps: [], produces: [], cacheKeys: [], dynamic: false },
      },
    };
    const r = validateExecutionPlan(bad);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.errors.map((e) => e.code)).toContain("bad_post");
  });
});
