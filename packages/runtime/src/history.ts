/**
 * Run-history subscriber: a sink on the event stream that persists run/stage
 * metadata to a {@link RunStore}, writes per-stage logs to disk, and a `run.json`
 * summary. Like every other consumer, it just subscribes — it does not drive
 * execution.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ExecEvent } from "@flowwright/core";
import type { RunRepository } from "./store.js";

export interface HistoryOptions {
  store: RunRepository;
  /** Directory for per-run logs (e.g. `<cwd>/.flowwright/runs`). */
  logsDir: string;
  git?: { branch?: string; sha?: string };
  /** Associate the run with a project (platform mode). */
  projectId?: string;
  /** Who/what started this run (user name, `webhook:github`, `schedule`, …). */
  triggeredBy?: string;
  /** Run-id generator (default: timestamp + random suffix). Injectable for tests. */
  genId?: () => string;
}

export function createHistorySubscriber(opts: HistoryOptions): (event: ExecEvent) => void {
  const genId = opts.genId ?? defaultGenId;
  const names = new Map<string, string>();
  const startedAt = new Map<string, number>();
  const logs = new Map<string, string[]>();
  const summary: Array<{ id: string; name: string; status: string; durationMs: number }> = [];

  let runId = "";
  let runDir = "";
  let pipeline = "pipeline";
  let order = 0;

  return (e) => {
    switch (e.type) {
      case "run.started":
        runId = genId();
        pipeline = e.plan.name;
        runDir = join(opts.logsDir, runId);
        safe(() => mkdirSync(join(runDir, "logs"), { recursive: true }));
        safe(() =>
          opts.store.startRun({
            id: runId,
            pipeline,
            startedAt: e.at,
            ...(opts.git?.branch !== undefined ? { gitBranch: opts.git.branch } : {}),
            ...(opts.git?.sha !== undefined ? { gitSha: opts.git.sha } : {}),
            ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
            ...(opts.triggeredBy !== undefined ? { triggeredBy: opts.triggeredBy } : {}),
          }),
        );
        return;
      case "stage.started":
        names.set(e.stageId, e.name);
        startedAt.set(e.stageId, e.at);
        return;
      case "step.output": {
        const buf = logs.get(e.stageId) ?? [];
        buf.push(e.chunk);
        logs.set(e.stageId, buf);
        return;
      }
      case "stage.finished": {
        flushLog(runDir, e.stageId, logs);
        const start = startedAt.get(e.stageId) ?? e.at - e.durationMs;
        record(e.stageId, names.get(e.stageId) ?? e.stageId, e.status, e.durationMs, e.attempts, start, e.at);
        return;
      }
      case "stage.skipped":
        record(e.stageId, names.get(e.stageId) ?? e.stageId, "skipped", 0, 0, e.at, e.at);
        return;
      case "run.finished":
        safe(() => opts.store.finishRun(runId, { status: e.status, exitCode: e.exitCode, finishedAt: e.at, durationMs: e.durationMs }));
        safe(() =>
          writeFileSync(
            join(runDir, "run.json"),
            JSON.stringify({ id: runId, pipeline, status: e.status, exitCode: e.exitCode, durationMs: e.durationMs, stages: summary }, null, 2),
          ),
        );
        return;
      // History records the run and its stages; per-step and cache/stash events
      // are the event log's job, not this subscriber's. Listed explicitly so a
      // new ExecEvent variant has to be triaged here rather than vanishing.
      case "step.started":
      case "step.finished":
      case "cache.restored":
      case "cache.saved":
      case "stash.saved":
      case "stash.restored":
        return;
      default: {
        const never: never = e;
        return never;
      }
    }
  };

  function record(
    stageId: string,
    name: string,
    status: string,
    durationMs: number,
    attempts: number,
    started: number,
    finished: number,
  ): void {
    safe(() =>
      opts.store.addStage({ runId, stageId, name, status, durationMs, attempts, orderIndex: order++, startedAt: started, finishedAt: finished }),
    );
    summary.push({ id: stageId, name, status, durationMs });
  }
}

function flushLog(runDir: string, stageId: string, logs: Map<string, string[]>): void {
  const chunks = logs.get(stageId);
  if (chunks === undefined || chunks.length === 0) return;
  safe(() => writeFileSync(join(runDir, "logs", `${stageId}.log`), chunks.join("")));
  logs.delete(stageId);
}

function defaultGenId(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${ts}-${randomBytes(2).toString("hex")}`;
}

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    /* history is best-effort; never fail a run on a write error */
  }
}
