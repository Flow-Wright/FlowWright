import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { MetricsRegistry, instrumentStoreWrites, isBusyError } from "../src/metrics-registry.js";

let dir: string;
let store: RunStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-metrics-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("MetricsRegistry", () => {
  it("counts claims, appends, writes and SSE connections", () => {
    const reg = new MetricsRegistry();
    reg.recordClaim(5, "claimed");
    reg.recordClaim(2, "empty");
    reg.recordClaim(1, "error", true);
    reg.recordWrite(3, false);
    reg.recordEventAppend();
    reg.recordEventAppend();
    reg.sseOpen();
    reg.sseOpen();
    reg.sseClose();

    const s = reg.snapshot();
    expect(s.claim).toMatchObject({ count: 3, failures: 1, busy: 1 });
    expect(s.claim.durationMsSum).toBe(8);
    expect(s.events.appended).toBe(2);
    expect(s.db.writes).toBe(1);
    expect(s.sse.connections).toBe(1);
  });

  it("never lets the SSE gauge go negative", () => {
    const reg = new MetricsRegistry();
    reg.sseClose();
    expect(reg.sseCount).toBe(0);
  });

  it("classifies SQLite contention errors", () => {
    expect(isBusyError(new Error("SQLITE_BUSY: database is locked"))).toBe(true);
    expect(isBusyError(new Error("database is locked"))).toBe(true);
    expect(isBusyError(new Error("no such table: runs"))).toBe(false);
  });
});

describe("instrumentStoreWrites", () => {
  it("feeds claim/append/heartbeat through to the registry", async () => {
    const reg = new MetricsRegistry();
    const wrapped = instrumentStoreWrites(store, reg);

    // Empty store: a claim succeeds (returns null) and counts as one write.
    expect(await wrapped.claimNextRun({ workerId: "w1", labels: [], capabilities: [], leaseMs: 1000, now: 1 })).toBeNull();
    await wrapped.appendRunEvent({ runId: "r1", type: "phase", emittedAt: 1, payload: { type: "phase" } });
    await wrapped.heartbeatWorker("w1", { active: 0, lastSeen: 2 });

    const s = reg.snapshot();
    expect(s.claim.count).toBe(1);
    expect(s.claim.failures).toBe(0);
    expect(s.events.appended).toBe(1);
    // claim + append + heartbeat = three instrumented writes.
    expect(s.db.writes).toBe(3);
    expect(s.db.busy).toBe(0);
  });

  it("passes reads through unchanged", async () => {
    const reg = new MetricsRegistry();
    const wrapped = instrumentStoreWrites(store, reg);
    expect(await wrapped.listRuns(10)).toEqual([]);
    // A read must not touch write counters.
    expect(reg.snapshot().db.writes).toBe(0);
  });
});
