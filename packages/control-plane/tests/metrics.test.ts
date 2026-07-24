import { describe, it, expect } from "vitest";
import type { WorkerDto } from "@flowwright/api-contract";
import { collectMetrics, renderPrometheus } from "../src/metrics.js";

function worker(id: string, status: WorkerDto["status"]): WorkerDto {
  return { id, host: "h", pid: 1, concurrency: 1, active: 0, labels: [], capabilities: [], availableSlots: 1, version: "v", protocol: 1, startedAt: 0, lastSeen: 0, status, identity: null, trusted: false, trustedLabels: [] };
}

describe("collectMetrics", () => {
  it("summarizes queue stats and worker status breakdown", () => {
    const workers = [worker("a", "online"), worker("b", "online"), worker("c", "stale"), worker("d", "draining"), worker("e", "incompatible")];
    const m = collectMetrics(workers, { queued: 3, running: 2, concurrency: 4 });
    expect(m).toMatchObject({
      queue: { queued: 3, running: 2, concurrency: 4 },
      workers: { total: 5, online: 2, stale: 1, draining: 1, incompatible: 1 },
      });
  });

  it("defaults to zeroed queue stats when no queue is present", () => {
    const m = collectMetrics([]);
    expect(m.queue).toEqual({ queued: 0, running: 0, concurrency: 0 });
    expect(m.workers).toMatchObject({ total: 0, online: 0, stale: 0, draining: 0, incompatible: 0 });
  });

  it("derives the oldest heartbeat age and includes the runtime snapshot", () => {
    const workers = [{ ...worker("a", "online"), lastSeen: 9_000 }, { ...worker("b", "online"), lastSeen: 5_000 }];
    const m = collectMetrics(workers, undefined, undefined, {
      nowMs: 10_000,
      runtime: { claim: { count: 4, failures: 1, busy: 0, durationMsSum: 12 }, events: { appended: 7 }, db: { writes: 11, busy: 0, durationMsSum: 20 }, sse: { connections: 2 }, outbound: { proxy: { ok: 3, error: 1 }, direct: { ok: 2, error: 0 }, failures: { connect: 1 } }, registration: { created: 0, closed: 0, invalid: 0, conflict: 0, limited: 0, error: 0 } },
    });
    expect(m.workers.heartbeatAgeMaxMs).toBe(5_000); // 10_000 - min(lastSeen)=5_000
    expect(m.runtime?.events.appended).toBe(7);
    expect(m.runtime?.sse.connections).toBe(2);
  });
});

describe("renderPrometheus", () => {
  it("renders gauges and labeled worker series", () => {
    const text = renderPrometheus({
      queue: { queued: 3, running: 2, concurrency: 4 },
      workers: { total: 4, online: 2, stale: 1, draining: 1, incompatible: 0 },
    });
    expect(text).toContain("flowwright_queue_depth 3");
    expect(text).toContain("flowwright_queue_running 2");
    expect(text).toContain("flowwright_queue_concurrency 4");
    expect(text).toContain('flowwright_workers{status="online"} 2');
    expect(text).toContain('flowwright_workers{status="draining"} 1');
    expect(text).toContain("flowwright_workers_total 4");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("renders the runtime series when present", () => {
    const text = renderPrometheus({
      queue: { queued: 0, running: 0, concurrency: 0 },
      workers: { total: 1, online: 1, stale: 0, draining: 0, incompatible: 0, heartbeatAgeMaxMs: 1500 },
      runtime: { claim: { count: 4, failures: 1, busy: 2, durationMsSum: 12 }, events: { appended: 7 }, db: { writes: 11, busy: 2, durationMsSum: 20 }, sse: { connections: 3 } },
    });
    expect(text).toContain("flowwright_worker_heartbeat_age_ms 1500");
    expect(text).toContain("flowwright_claim_duration_ms_count 4");
    expect(text).toContain("flowwright_claim_failures_total 1");
    expect(text).toContain("flowwright_event_appends_total 7");
    expect(text).toContain("flowwright_db_busy_total 2");
    expect(text).toContain("flowwright_sse_connections 3");
  });
});
