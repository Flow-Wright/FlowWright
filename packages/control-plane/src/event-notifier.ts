/**
 * Run-event fanout.
 *
 * The durable event log stays authoritative: SSE streamers always replay from a
 * cursor over `getRunEvents`. This notifier is *acceleration only* — it wakes a
 * streamer the instant a new event is appended in this process, so live viewers
 * don't each poll the database every 200ms. A streamer keeps a long safety-net
 * poll as well, so a missed notification (or an append from another process,
 * pre- `LISTEN/NOTIFY`) only adds latency, never gaps.
 *
 * The in-process notifier covers the common single-server deployment (server +
 * in-process worker loop). Cross-process fanout (delegated workers, multiple
 * servers) is  via PostgreSQL `LISTEN/NOTIFY`, which implements this same
 * interface.
 */
import type { RunStore } from "@flowwright/runtime";

export interface EventNotifier {
  /** Signal that a new event was durably appended for `runId` (post-commit). */
  notify(runId: string): void;
  /** Wake `onEvent` whenever `runId` gets a new event. Returns an unsubscribe. */
  subscribe(runId: string, onEvent: () => void): () => void;
  /** Release any resources (e.g. a LISTEN connection). Optional. */
  close?(): Promise<void>;
}

/** A simple same-process notifier: a `runId → listeners` map. */
export function createInProcessEventNotifier(): EventNotifier {
  const subscribers = new Map<string, Set<() => void>>();
  return {
    notify(runId) {
      const set = subscribers.get(runId);
      if (set === undefined) return;
      // Copy: a listener may unsubscribe (mutating the set) during dispatch.
      for (const fn of [...set]) {
        try {
          fn();
        } catch {
          /* a listener throwing must not stop the others */
        }
      }
    },
    subscribe(runId, onEvent) {
      let set = subscribers.get(runId);
      if (set === undefined) {
        set = new Set();
        subscribers.set(runId, set);
      }
      set.add(onEvent);
      return () => {
        const s = subscribers.get(runId);
        if (s) {
          s.delete(onEvent);
          if (s.size === 0) subscribers.delete(runId);
        }
      };
    },
  };
}

/**
 * Wrap a store so every durable `appendRunEvent` pings the notifier *after* the
 * write commits — the bridge between the append path (worker loop, ingest) and
 * the SSE streamers, both in this process. Reads and other writes pass through.
 */
export function notifyOnAppend(store: RunStore, notifier: EventNotifier): RunStore {
  const appendRunEvent: RunStore["appendRunEvent"] = async (e) => {
    await store.appendRunEvent(e);
    notifier.notify(e.runId);
  };
  return { ...store, appendRunEvent };
}
