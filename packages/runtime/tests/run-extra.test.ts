import { describe, it, expect } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline, stage, sh, file, stash, unstash, buildExecutionPlan, type ExecEvent, type IRStep } from "@flowwright/core";
import { runPlan } from "../src/run.js";
import type { StepExecutor, StepRunContext, StepRunResult } from "../src/executor.js";

/** Executor that fails any step whose id starts with a given stage id. */
class FailStage implements StepExecutor {
  constructor(private readonly failing: string) {}
  run(step: IRStep, _ctx: StepRunContext): Promise<StepRunResult> {
    const failed = step.id.startsWith(`${this.failing}:`);
    return Promise.resolve({ status: failed ? "failed" : "success", exitCode: failed ? 1 : 0 });
  }
}

function finishedStages(events: ExecEvent[]): string[] {
  return events.filter((e): e is Extract<ExecEvent, { type: "stage.finished" }> => e.type === "stage.finished").map((e) => e.stageId);
}

describe("post lifecycle", () => {
  it("runs always + failure (not success) when the pipeline fails", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "p",
        stages: [stage("build", async () => { await sh(["make"]); })],
        post: {
          always: async () => { await sh(["cleanup"]); },
          success: async () => { await sh(["ship"]); },
          failure: async () => { await sh(["notify"]); },
        },
      }),
    );
    const events: ExecEvent[] = [];
    const res = await runPlan(plan, { executor: new FailStage("build"), emit: (e) => events.push(e) });

    expect(res.status).toBe("failed");
    const finished = finishedStages(events);
    expect(finished).toContain("post-always");
    expect(finished).toContain("post-failure");
    expect(finished).not.toContain("post-success");
  });

  it("runs always + success (not failure) when the pipeline passes", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "p",
        stages: [stage("build", async () => { await sh(["make"]); })],
        post: { always: async () => { await sh(["cleanup"]); }, failure: async () => { await sh(["notify"]); }, success: async () => { await sh(["ship"]); } },
      }),
    );
    const events: ExecEvent[] = [];
    const res = await runPlan(plan, { executor: new FailStage("none"), emit: (e) => events.push(e) });

    expect(res.status).toBe("success");
    const finished = finishedStages(events);
    expect(finished).toContain("post-always");
    expect(finished).toContain("post-success");
    expect(finished).not.toContain("post-failure");
  });

  it("runs only always on cancel — under a fresh signal — keeping the run cancelled", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "p",
        stages: [stage("build", async () => { await sh(["make"]); })],
        post: {
          always: async () => { await sh(["cleanup"]); },
          success: async () => { await sh(["ship"]); },
          failure: async () => { await sh(["notify"]); },
        },
      }),
    );
    const ran: string[] = [];
    const executor: StepExecutor = {
      run(step) { ran.push(step.id); return Promise.resolve({ status: "success", exitCode: 0 }); },
    };
    const events: ExecEvent[] = [];
    // Already-aborted signal → the DAG is cancelled before any stage runs.
    const res = await runPlan(plan, { executor, emit: (e) => events.push(e), signal: AbortSignal.abort() });

    expect(res.status).toBe("cancelled");
    expect(res.exitCode).toBe(130);
    const finished = finishedStages(events);
    expect(finished).toContain("post-always");
    expect(finished).not.toContain("post-success");
    expect(finished).not.toContain("post-failure");
    // `always` ran its step under the fresh signal; the DAG stage never ran.
    expect(ran.some((id) => id.startsWith("post-always:"))).toBe(true);
    expect(ran.some((id) => id.startsWith("build:"))).toBe(false);
  });
});

describe("file.write + stash round-trip (real executor)", () => {
  it("writes a file, stashes it, survives a deletion, and unstashes it in a later stage", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "fw-stash-"));
    try {
      const plan = await buildExecutionPlan(
        pipeline({
          name: "p",
          stages: [
            stage("gen", async () => {
              await file.write("dist/app.txt", "hello");
              await stash("ws", { includes: ["dist/**"] });
            }),
            stage("wipe", { needs: ["gen"], run: async () => { await sh(["rm", "-rf", "dist"]); } }),
            stage("use", {
              needs: ["wipe"],
              run: async () => {
                await unstash("ws");
                await sh(["cat", "dist/app.txt"]);
              },
            }),
          ],
        }),
      );
      const res = await runPlan(plan, { cwd });
      expect(res.status).toBe("success"); // the final `cat` only succeeds if unstash restored the file

      // The write itself landed under cwd.
      const gen = await buildExecutionPlan(pipeline({ name: "w", stages: [stage("g", async () => { await file.write("only.txt", "x"); })] }));
      await runPlan(gen, { cwd });
      expect(await readFile(join(cwd, "only.txt"), "utf8")).toBe("x");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
