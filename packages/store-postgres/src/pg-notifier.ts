/**
 * Cross-process run-event fanout via PostgreSQL `LISTEN/NOTIFY`.
 *
 * The Postgres store's `appendRunEvent` emits `pg_notify('flowwright_run_events',
 * <runId>)` on commit (see `pg-store.ts`). This notifier holds one dedicated
 * `LISTEN` connection and dispatches each notification to the SSE streamers
 * subscribed to that run — so an append in *any* process (a delegated worker, a
 * second server) wakes viewers everywhere. The durable log stays authoritative;
 * this is pure acceleration, and a streamer's safety-net poll covers any dropped
 * notification.
 *
 * Structurally implements control-plane's `EventNotifier` (`notify`/`subscribe`/
 * `close`), plus `start` to open the LISTEN connection.
 */
import { Client, type ClientConfig } from "pg";

/** The NOTIFY channel the Postgres store publishes run-event appends on. */
export const RUN_EVENTS_CHANNEL = "flowwright_run_events";

export interface PostgresEventNotifier {
  /** Open the dedicated LISTEN connection. Call once before subscribing. */
  start(): Promise<void>;
  /** No-op: appends self-notify via `pg_notify` on commit. Present for interface
   * parity with the in-process notifier. */
  notify(runId: string): void;
  /** Wake `onEvent` whenever `runId` gets a new event (any process). */
  subscribe(runId: string, onEvent: () => void): () => void;
  /** Close the LISTEN connection. */
  close(): Promise<void>;
}

export function createPostgresEventNotifier(config: string | ClientConfig): PostgresEventNotifier {
  const subscribers = new Map<string, Set<() => void>>();
  const client = new Client(typeof config === "string" ? { connectionString: config } : config);

  const dispatch = (runId: string): void => {
    const set = subscribers.get(runId);
    if (set === undefined) return;
    for (const fn of [...set]) {
      try {
        fn();
      } catch {
        /* one listener throwing must not stop the others */
      }
    }
  };

  return {
    async start() {
      await client.connect();
      client.on("notification", (msg) => {
        if (msg.payload) dispatch(msg.payload);
      });
      // A dropped LISTEN connection degrades to the streamers' safety-net
      // poll, never to gaps.
      await client.query(`LISTEN ${RUN_EVENTS_CHANNEL}`);
    },
    notify() {
      /* no-op — the store's append issues pg_notify on commit */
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
    async close() {
      try {
        await client.end();
      } catch {
        /* already closed */
      }
    },
  };
}
