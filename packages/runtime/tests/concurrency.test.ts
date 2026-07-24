import { describe, it, expect } from "vitest";
import { pipeline, stage, sh, buildExecutionPlan } from "@flowwright/core";
import type { IRStep } from "@flowwright/core";
import type { StepExecutor, StepRunContext, StepRunResult } from "../src/executor.js";
import { drive } from "../src/testing.js";

/** Three independent stages (no `needs`) so the scheduler is free to overlap them. */
const fanout = () =>
  buildExecutionPlan(
    pipeline({
      name: "fan",
      stages: [
        stage("A", async () => void (await sh`echo a`)),
        stage("B", async () => void (await sh`echo b`)),
        stage("C", async () => void (await sh`echo c`)),
      ],
    }),
  );

/** Records peak concurrent in-flight steps. Non-blocking (resolves after a tick). */
class PeakExecutor implements StepExecutor {
  active = 0;
  peak = 0;
  async run(_step: IRStep, _ctx: StepRunContext): Promise<StepRunResult> {
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    await Promise.resolve();
    this.active--;
    return { status: "success", exitCode: 0 };
  }
}

/** Releases each step only once `need` steps are simultaneously in-flight. If the
 * scheduler ran sequentially, the barrier would never reach `need` → the run hangs
 * (the test times out and fails). Reaching success PROVES real overlap. */
class BarrierExecutor implements StepExecutor {
  peak = 0;
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private readonly need: number) {}
  run(_step: IRStep, _ctx: StepRunContext): Promise<StepRunResult> {
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    return new Promise<StepRunResult>((resolve) => {
      this.waiters.push(() => {
        this.active--;
        resolve({ status: "success", exitCode: 0 });
      });
      if (this.waiters.length >= this.need) for (const w of this.waiters.splice(0)) w();
    });
  }
}

describe("runPlan — concurrency", () => {
  it("runs independent stages strictly one-at-a-time by default (concurrency 1)", async () => {
    const exec = new PeakExecutor();
    const { res } = await drive(await fanout(), { executor: exec });
    expect(res.status).toBe("success");
    expect(exec.peak).toBe(1);
  });

  it("overlaps independent stages when concurrency > 1", async () => {
    const exec = new BarrierExecutor(3); // only completes if all 3 are in-flight together
    const { res } = await drive(await fanout(), { executor: exec, concurrency: 3 });
    expect(res.status).toBe("success");
    expect(exec.peak).toBe(3);
  });

  it("honors the plan's declared concurrency with no executor option", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "fan",
        concurrency: 2,
        stages: [stage("A", async () => void (await sh`echo a`)), stage("B", async () => void (await sh`echo b`))],
      }),
    );
    const exec = new BarrierExecutor(2);
    const { res } = await drive(plan, { executor: exec }); // no concurrency option → plan wins
    expect(res.status).toBe("success");
    expect(exec.peak).toBe(2);
  });

  it("still skips downstream when an upstream fails, under concurrency", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "mix",
        concurrency: 3,
        stages: [
          stage("A", async () => void (await sh`echo a`)),
          stage("B", async () => void (await sh`echo b`)),
          stage("C", { needs: ["a"], run: async () => void (await sh`echo c`) }),
        ],
      }),
    );
    // Fail only stage A's step; B is independent, C needs A.
    const exec: StepExecutor = {
      run: (step) => Promise.resolve(step.id.startsWith("a") ? { status: "failed", exitCode: 1 } : { status: "success", exitCode: 0 }),
    };
    const { res, events } = await drive(plan, { executor: exec });
    expect(res.status).toBe("failed");
    const skipped = events.filter((e) => e.type === "stage.skipped").map((e) => (e as { stageId: string }).stageId);
    const finished = events.filter((e) => e.type === "stage.finished").map((e) => (e as { stageId: string }).stageId);
    expect(skipped).toContain("c"); // downstream of the failure skipped
    expect(finished).toContain("b"); // independent stage still ran
  });

  it("runs post.always even under concurrency", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "p",
        concurrency: 2,
        stages: [stage("A", async () => void (await sh`echo a`)), stage("B", async () => void (await sh`echo b`))],
        post: { always: async () => void (await sh`echo cleanup`) },
      }),
    );
    const exec = new PeakExecutor();
    const { events } = await drive(plan, { executor: exec });
    const started = events.filter((e) => e.type === "stage.started").map((e) => (e as { stageId: string }).stageId);
    expect(started).toContain("post-always");
  });
});
