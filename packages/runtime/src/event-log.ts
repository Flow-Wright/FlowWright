/**
 * Durable event-log subscriber: appends every execution event to the shared
 * {@link RunStore} event log, assigning a monotonic per-run sequence. This is
 * what lets the server stream a run that a *remote* worker is executing — and
 * lets a disconnected consumer reconnect with a cursor and replay what it
 * missed. Like every other consumer it just subscribes; it never drives
 * execution, and a write failure never fails the run.
 */
import type { ExecEvent } from "@flowwright/core";
import type { EventRepository } from "./store.js";

export interface EventLogOptions {
  store: EventRepository;
  /** The run these events belong to (its id is stable across the run). */
  runId: string;
  /** Identity of the executing worker, if any. */
  workerId?: string;
  /** Clock for events that carry no `at` (e.g. step.output). */
  now?: () => number;
}

export function createEventLogSubscriber(opts: EventLogOptions): (event: ExecEvent) => void {
  const now = opts.now ?? (() => Date.now());
  // Serialize appends into a per-run chain. `appendRunEvent` derives the next
  // sequence as `MAX(sequence)+1`; on an async store (Postgres) two events
  // emitted in the same tick would otherwise both read the same MAX and collide
  // on the `(run_id, sequence)` PK — and could even land out of order. Chaining
  // keeps them ordered and one-at-a-time regardless of store sync/async, while
  // the listener stays fire-and-forget (a write failure never fails the run).
  let tail: Promise<void> = Promise.resolve();
  return (e) => {
    const emittedAt = typeof (e as { at?: number }).at === "number" ? (e as { at: number }).at : now();
    tail = tail.then(() =>
      opts.store.appendRunEvent({
        runId: opts.runId,
        type: e.type,
        emittedAt,
        ...(opts.workerId !== undefined ? { workerId: opts.workerId } : {}),
        payload: e,
      }),
    ).catch(() => {
      /* event log is best-effort; never fail a run on a write error */
    });
  };
}
