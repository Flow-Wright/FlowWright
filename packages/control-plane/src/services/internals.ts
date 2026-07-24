/** Validate + policy-gate an uploaded plan (shared by the upload controller). */
import {
  evaluatePolicy,
  validateExecutionPlan,
  type ExecutionPlan,
} from "@flowwright/core";
import {
  LocalShellExecutor,
  createEventLogSubscriber,
  createHistorySubscriber,
  runPlan,
} from "@flowwright/runtime";
import { fail, now, ok, type ServiceContext, type ServiceResult } from "./kernel.js";

export function validatePlan(
  ctx: ServiceContext,
  planInput: unknown
): ServiceResult<ExecutionPlan> {
  const validation = validateExecutionPlan(planInput);
  if (!validation.ok)
    return fail({
      kind: "invalid",
      message: "invalid plan",
      code: "runs.invalidPlan",
      details: validation.errors,
    });
  const policyResult = evaluatePolicy(validation.plan, ctx.policy ?? {});
  if (!policyResult.ok)
    return fail({
      kind: "forbidden",
      message: "policy violation",
      code: "runs.policyViolation",
      violations: policyResult.violations,
    });
  return ok(validation.plan as ExecutionPlan);
}

// --- internals -------------------------------------------------------------

export function runPlanInBackground(
  ctx: ServiceContext,
  plan: ExecutionPlan,
  runId: string,
  triggeredBy: string
): void {
  const history = createHistorySubscriber({
    store: ctx.store,
    logsDir: ctx.logsRoot,
    genId: () => runId,
    triggeredBy,
  });
  const eventLog = createEventLogSubscriber({ store: ctx.store, runId });
  const executor = ctx.executor ?? new LocalShellExecutor();
  void runPlan(plan, {
    cwd: ctx.cwd ?? ".",
    env: ctx.env,
    executor,
    emit: (e) => {
      history(e);
      eventLog(e);
    },
  }).catch(async () => {
    try {
      await ctx.store.finishRun(runId, {
        status: "failed",
        exitCode: 1,
        finishedAt: now(ctx),
        durationMs: 0,
      });
    } catch {
      /* store closed during shutdown */
    }
  });
}
