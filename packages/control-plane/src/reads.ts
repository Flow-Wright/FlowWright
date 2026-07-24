/**
 * Framework-independent read services for run detail and the run-events page.
 *
 * The legacy dashboard handler and the Nest `RunsController` both call these, so
 * the read contract (log-tail assembly, replayable/queuePosition derivation,
 * events cursor/`done` semantics) lives in exactly one place. HTTP concerns
 * (cursor/header parsing, SSE) stay in the boundary; these take an already-parsed
 * numeric cursor.
 */
import { FileLogStore, type LogStore, type RunStore } from "@flowwright/runtime";
import type { RunDetailDto, RunEventsPageDto, WorkerDto } from "@flowwright/api-contract";
import { readStageLogTail } from "./logs.js";
import { classifyRunCapacity } from "./capacity.js";

/** A run is terminal once it has left the queued/running states. */
export function isTerminal(status: string): boolean {
  return status !== "queued" && status !== "running";
}

/** Assemble the full run-detail DTO (run + stages + tailed logs), or null if the
 * run does not exist. */
export async function buildRunDetail(store: RunStore, logsRoot: string, id: string, capacity?: { workers: WorkerDto[] }, logStore?: LogStore): Promise<RunDetailDto | null> {
  const run = await store.getRun(id);
  if (run === null) return null;
  const commitRow = await store.getCommitForRun(id);
  const commit = commitRow === null || commitRow.message === ""
    ? null
    : { message: commitRow.message, authorName: commitRow.authorName, authoredAt: commitRow.authoredAt };
  const stages = await store.getStages(id);
  const logs: Record<string, string> = {};
  const logSizes: Record<string, number> = {};
  const logsTruncated: Record<string, boolean> = {};
  const logs_ = logStore ?? new FileLogStore(logsRoot);
  for (const s of stages) {
    const tail = await readStageLogTail(logs_, id, s.stageId);
    if (tail === null) continue;
    logs[s.stageId] = tail.content;
    logSizes[s.stageId] = tail.size;
    if (tail.truncated) logsTruncated[s.stageId] = true;
  }
  return {
    run: { ...run, commit },
    stages,
    logs,
    logSizes,
    ...(Object.keys(logsTruncated).length > 0 ? { logsTruncated } : {}),
    replayable: (await store.getRunPlan(id)) !== null,
    queuePosition: run.status === "queued" ? await store.queuePosition(id) : null,
    // explain why a queued run is waiting (compatible-worker capacity).
    ...(run.status === "queued" && capacity !== undefined
      ? (() => {
          const c = classifyRunCapacity(run, capacity.workers);
          return { capacityState: c.state, capacityExplanation: c.explanation };
        })()
      : { capacityState: null }),
  };
}

/** Build one page of a run's event stream from a numeric cursor, or null if the
 * run does not exist. `done` lets a poller stop once the run is terminal. */
export async function buildRunEventsPage(store: RunStore, id: string, after: number): Promise<RunEventsPageDto | null> {
  const run = await store.getRun(id);
  if (run === null) return null;
  const events = await store.getRunEvents(id, after);
  const last = events.length > 0 ? events[events.length - 1]!.sequence : after;
  return { events, cursor: last, status: run.status, done: isTerminal(run.status) };
}
