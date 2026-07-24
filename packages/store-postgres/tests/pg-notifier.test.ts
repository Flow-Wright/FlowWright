/**
 * PostgreSQL LISTEN/NOTIFY cross-process fanout. The store's
 * `appendRunEvent` (on one connection) must wake a notifier LISTENing on a
 * *separate* connection — i.e. an append in another process reaches every
 * server's SSE streamers.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { createPostgresEventNotifier, openPostgresStore, type PostgresEventNotifier } from "../src/index.js";
import type { RunStore } from "@flowwright/runtime";

const SKIP = process.env.FW_SKIP_PG_TESTS === "1";

const waitFor = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe.skipIf(SKIP)("Postgres LISTEN/NOTIFY fanout", () => {
  let container: StartedPostgreSqlContainer;
  let store: RunStore;
  let notifier: PostgresEventNotifier;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    const uri = container.getConnectionUri();
    store = await openPostgresStore(uri); // creates schema; its appends pg_notify
    notifier = createPostgresEventNotifier(uri); // separate connection — simulates another process
    await notifier.start();
  });

  afterAll(async () => {
    await notifier?.close();
    await store?.close();
    await container?.stop();
  });

  it("wakes a subscriber on the LISTEN connection when an event is appended elsewhere", async () => {
    const fired: string[] = [];
    const off = notifier.subscribe("hot", () => fired.push("hot"));
    let other = 0;
    notifier.subscribe("other", () => other++);

    // Append on the store's pool — a different connection than the LISTEN one.
    await store.appendRunEvent({ runId: "hot", type: "step.output", emittedAt: 1, payload: { msg: "x" } });
    await waitFor(() => fired.length > 0);
    expect(fired).toEqual(["hot"]);
    expect(other).toBe(0); // a different run's subscriber is untouched

    // The event is also durably stored (the notify is acceleration, not the truth).
    expect((await store.getRunEvents("hot", 0, 10)).map((e) => e.sequence)).toEqual([1]);

    off();
    await store.appendRunEvent({ runId: "hot", type: "log", emittedAt: 2, payload: {} });
    await new Promise((r) => setTimeout(r, 100));
    expect(fired).toEqual(["hot"]); // unsubscribed — no further wakes
  });
});
