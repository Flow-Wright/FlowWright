/**
 * The typed execution event stream — the single state seam.
 *
 * Execution emits an ordered stream of these; the console renderer, SQLite
 * writer, `run.json` writer, secret redactor and any UI are all *subscribers*.
 * Every event references IR ids (`stageId`, `stepId`) so logs/state/UI join back
 * to the plan. These types are pure (no Node deps) so any subscriber can import
 * them; the emitter lives in `@flowwright/runtime`.
 */
import type { ExecutionPlan } from "./ir.js";

export type RunStatus = "success" | "failed" | "cancelled";
export type StageStatus = "success" | "failed" | "skipped" | "cancelled";
export type StepStatus = "success" | "failed" | "cancelled";
export type OutputStream = "stdout" | "stderr";

/** Why a stage did not run. */
export type SkipReason = "when" | "upstream-failed" | "cancelled";

export type ExecEvent =
  | { readonly type: "run.started"; readonly plan: ExecutionPlan; readonly at: number }
  | {
      readonly type: "run.finished";
      readonly status: RunStatus;
      readonly exitCode: number;
      readonly durationMs: number;
      readonly at: number;
    }
  | { readonly type: "stage.started"; readonly stageId: string; readonly name: string; readonly at: number }
  | { readonly type: "stage.skipped"; readonly stageId: string; readonly reason: SkipReason; readonly at: number }
  | {
      readonly type: "stage.finished";
      readonly stageId: string;
      readonly status: StageStatus;
      readonly durationMs: number;
      /**
       * Attempts made, including retries. Normally `>= 1`; `0` when the stage
       * failed before its first attempt — credential resolution or service
       * startup — so no command ever ran.
       */
      readonly attempts: number;
      readonly at: number;
    }
  | {
      readonly type: "step.started";
      readonly stageId: string;
      readonly stepId: string;
      /** Human-readable command (argv joined, or the raw shell string). */
      readonly display: string;
      readonly at: number;
    }
  | {
      readonly type: "step.output";
      readonly stageId: string;
      readonly stepId: string;
      readonly stream: OutputStream;
      readonly chunk: string;
      readonly at: number;
    }
  | {
      readonly type: "step.finished";
      readonly stageId: string;
      readonly stepId: string;
      readonly status: StepStatus;
      readonly exitCode: number | null;
      readonly durationMs: number;
      readonly at: number;
    }
  | {
      readonly type: "cache.restored";
      readonly stageId: string;
      readonly path: string;
      readonly key: string;
      readonly hit: boolean;
      readonly at: number;
    }
  | { readonly type: "cache.saved"; readonly stageId: string; readonly path: string; readonly key: string; readonly at: number }
  | { readonly type: "stash.saved"; readonly stageId: string; readonly name: string; readonly at: number }
  | { readonly type: "stash.restored"; readonly stageId: string; readonly name: string; readonly hit: boolean; readonly at: number };

export type ExecEventType = ExecEvent["type"];
