/**
 * Test helpers for exercising plans without a shell — for runtime tests and for
 * shared-library authors testing their stages. Import from
 * `@flowwright/runtime/testing`. Framework-free (no vitest dependency).
 */
import type { ExecEvent, ExecutionPlan, IRStage, IRStep } from "@flowwright/core";
import type { StepExecutor, StepRunContext, StepRunResult } from "./executor.js";
import { runPlan, type RunPlanOptions, type RunResult } from "./run.js";

/** Deterministic step executor: records step ids and returns scripted results. */
export class FakeExecutor implements StepExecutor {
  readonly ran: string[] = [];
  constructor(private readonly resolver: (step: IRStep) => StepRunResult = () => ({ status: "success", exitCode: 0 })) {}
  run(step: IRStep, ctx: StepRunContext): Promise<StepRunResult> {
    this.ran.push(step.id);
    ctx.onOutput("stdout", `+ ${step.id}\n`);
    return Promise.resolve(this.resolver(step));
  }
}

/** Run a plan with a deterministic clock, collecting the event stream. */
export async function drive(
  plan: ExecutionPlan,
  opts: RunPlanOptions = {},
): Promise<{ res: RunResult; events: ExecEvent[]; types: string[] }> {
  const events: ExecEvent[] = [];
  let t = 0;
  const res = await runPlan(plan, { emit: (e) => events.push(e), now: () => t++, ...opts });
  return { res, events, types: events.map((e) => e.type) };
}

/** Find a stage by id, or throw. */
export function byId(stages: readonly IRStage[], id: string): IRStage {
  const s = stages.find((x) => x.id === id);
  if (!s) throw new Error(`no stage ${id}`);
  return s;
}

/** The first step's argv for a non-shell stage, or null if it's a shell/absent step. */
export function cmdOf(stage: IRStage): string[] | null {
  const step = stage.steps[0];
  return step && !step.shell && step.cmd !== null ? [...step.cmd] : null;
}
