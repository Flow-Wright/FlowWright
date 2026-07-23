/**
 * Heartbeat-loss alerting. A periodic sweep that turns the capacity
 * read model's `stale` status into an operational notification for instance
 * admins. It rides the idempotent outbox: the dedupe key pins the alert to the
 * worker's last heartbeat, which is stable for the duration of one outage and
 * changes on the next, so repeated sweeps emit exactly one alert per outage.
 */
import type { RunStore } from "@flowwright/runtime";
import { deriveWorker } from "./capacity.js";
import { emitNotificationEvent } from "./notifications.js";

export interface WorkerHealthDeps {
  store: RunStore;
  now: () => number;
  log?: (msg: string) => void;
}

/** One sweep: alert on every worker whose heartbeat has gone stale. */
export async function sweepWorkerHealth(deps: WorkerHealthDeps): Promise<number> {
  const now = deps.now();
  const workers = await deps.store.listWorkers();
  let emitted = 0;
  for (const row of workers) {
    if (deriveWorker(row, now).status !== "stale") continue;
    try {
      const first = await emitNotificationEvent(deps.store, {
        type: "worker.heartbeat_lost",
        workspaceId: null,
        sourceType: "worker",
        sourceId: row.id,
        occurredAt: now,
        dedupeKey: `worker.heartbeat_lost:${row.id}:${row.lastSeen}`,
        payload: { workerId: row.id, host: row.host, lastSeen: row.lastSeen, labels: row.labels },
      });
      if (first) emitted++;
    } catch (e) {
      deps.log?.(`worker-health sweep failed for ${row.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return emitted;
}

/** Poll worker health on an interval and emit heartbeat-loss alerts. */
export function startWorkerHealthSweep(deps: WorkerHealthDeps, intervalMs = 20_000): { stop: () => void } {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await sweepWorkerHealth(deps);
    } catch (e) {
      deps.log?.(`worker-health sweep pass failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  if ("unref" in timer) (timer as unknown as { unref: () => void }).unref();
  void tick();
  return { stop: () => clearInterval(timer) };
}
