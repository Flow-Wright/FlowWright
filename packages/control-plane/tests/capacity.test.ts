import { describe, it, expect } from "vitest";
import type { WorkerDto } from "@flowwright/api-contract";
import { classifyRunCapacity, deriveWorker, summarizeQueueCapacity } from "../src/capacity.js";
import type { WorkerRow } from "@flowwright/runtime";

function worker(over: Partial<WorkerDto>): WorkerDto {
  return {
    id: "w", host: "h", pid: 1, concurrency: 2, active: 0, labels: [], capabilities: [], availableSlots: 2,
    version: "v", protocol: 1, startedAt: 0, lastSeen: 0, status: "online", identity: null, trusted: false, trustedLabels: [], ...over,
  };
}

const run = (requiredLabels: string[] = [], requiredCapabilities: string[] = []) => ({ requiredLabels, requiredCapabilities });

describe("classifyRunCapacity", () => {
  it("ready when a compatible worker has a free slot", () => {
    const c = classifyRunCapacity(run([], ["docker"]), [worker({ capabilities: ["docker"], availableSlots: 1 })]);
    expect(c.state).toBe("ready");
  });

  it("waiting_capacity when compatible workers are saturated", () => {
    const c = classifyRunCapacity(run([], ["docker"]), [worker({ capabilities: ["docker"], active: 2, availableSlots: 0 })]);
    expect(c.state).toBe("waiting_capacity");
    expect(c.explanation).toMatch(/saturated/);
  });

  it("blocked_no_worker when no worker provides the requirement (with explanation)", () => {
    const c = classifyRunCapacity(run([], ["docker"]), [worker({ capabilities: ["linux"] })]);
    expect(c.state).toBe("blocked_no_worker");
    expect(c.explanation).toContain("capabilities: docker");
  });

  it("blocked_draining when the only compatible workers are draining", () => {
    const c = classifyRunCapacity(run(["gpu"]), [worker({ labels: ["gpu"], status: "draining" })]);
    expect(c.state).toBe("blocked_draining");
  });

  it("blocked_incompatible when matching workers are stale/incompatible", () => {
    const c = classifyRunCapacity(run(["gpu"]), [worker({ labels: ["gpu"], status: "stale" })]);
    expect(c.state).toBe("blocked_incompatible");
  });

  it("requires both labels and capabilities (AND)", () => {
    const workers = [worker({ labels: ["prod"], capabilities: ["docker"], availableSlots: 1 })];
    expect(classifyRunCapacity(run(["prod"], ["docker"]), workers).state).toBe("ready");
    expect(classifyRunCapacity(run(["prod"], ["gpu"]), workers).state).toBe("blocked_no_worker");
  });

  it("summarizes a queue by capacity state", () => {
    const workers = [worker({ capabilities: ["docker"], availableSlots: 1 })];
    const summary = summarizeQueueCapacity([run([], ["docker"]), run([], ["gpu"]), run()], workers);
    expect(summary.ready).toBe(2); // docker run + no-req run
    expect(summary.blocked_no_worker).toBe(1); // gpu run
  });
});

describe("deriveWorker", () => {
  const row = (over: Partial<WorkerRow>): WorkerRow => ({
    id: "w", host: "h", pid: 1, concurrency: 3, labels: [], capabilities: [], version: "v", protocol: 1, startedAt: 0, lastSeen: 0, active: 1, draining: false, identity: null, trusted: false, trustedLabels: [], proxyMode: null, proxyRevision: null, ...over,
  });

  it("computes availableSlots and status", () => {
    const w = deriveWorker(row({ concurrency: 3, active: 1, lastSeen: 1000 }), 1000);
    expect(w.availableSlots).toBe(2);
    expect(w.status).toBe("online");
  });

  it("floors availableSlots at 0 and marks stale workers", () => {
    const w = deriveWorker(row({ concurrency: 1, active: 5, lastSeen: 0 }), 999_999);
    expect(w.availableSlots).toBe(0);
    expect(w.status).toBe("stale");
  });
});
