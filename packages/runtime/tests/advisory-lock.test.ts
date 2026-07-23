/**
 * `withAdvisoryLock` is the mutual-exclusion primitive behind SCM reconciler
 * leases and OAuth refresh serialization. On single-node SQLite it is an
 * in-process keyed mutex: `wait: false` skips a busy key, `wait: true` queues.
 */
import { describe, it, expect } from "vitest";
import { openRunStore } from "../src/store.js";

describe("withAdvisoryLock", () => {
  it("skips a busy key when wait:false and serializes waiters when wait:true", async () => {
    const store = await openRunStore(":memory:");
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    // A acquires the lock and parks on the gate (holding it).
    const a = store.withAdvisoryLock("k", async () => { order.push("A-start"); await gate; order.push("A-end"); return 1; }, { wait: true });

    // B tries the same key without waiting → skipped, its body never runs.
    const skipped = await store.withAdvisoryLock("k", async () => { order.push("B"); return 2; }, { wait: false });
    expect(skipped).toEqual({ ran: false });

    // C waits for the key; it must run only after A releases.
    const c = store.withAdvisoryLock("k", async () => { order.push("C"); return 3; }, { wait: true });

    release();
    const [ra, rc] = await Promise.all([a, c]);
    expect(ra).toEqual({ ran: true, value: 1 });
    expect(rc).toEqual({ ran: true, value: 3 });
    expect(order).toEqual(["A-start", "A-end", "C"]);

    // A different key is independent (not blocked by the above).
    const other = await store.withAdvisoryLock("other", async () => 9, { wait: false });
    expect(other).toEqual({ ran: true, value: 9 });
  });
});
