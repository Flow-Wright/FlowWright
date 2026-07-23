import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { MetricsDtoSchema } from "@flowwright/api-contract";
import { createLogger, createRunQueue } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

let dir: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;
let logs: Array<Record<string, unknown>>;

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-obs-"));
  store = await openRunStore(join(dir, "state.db"));
  logs = [];
  const logger = createLogger({ level: "info", write: (l) => logs.push(JSON.parse(l) as Record<string, unknown>), now: () => "T" });
  const queue = createRunQueue({ store, logsRoot: join(dir, "runs"), concurrency: 0, genId: () => "run-1" });
  store.registerWorker({ id: "w1", host: "h", pid: 1, concurrency: 2, labels: [], capabilities: [], version: "v", protocol: 1, startedAt: Date.now(), lastSeen: Date.now() });
  store.addProject({ id: "p1", workspaceId: "ws-default", slug: "p", name: "app", repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
  // Open server (FW_AUTH=disabled) so the metrics/correlation probes read without auth.
  srv = await startTestServer({ store, logsRoot: join(dir, "runs"), cwd: dir, queue, logger, authMode: "disabled" });
  base = srv.base;
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("metrics endpoint", () => {
  it("serves a schema-valid JSON snapshot of queue + workers", async () => {
    const res = await fetch(`${base}/api/metrics`);
    const m = (await res.json()) as { workers: { heartbeatAgeMaxMs?: number }; runtime?: { sse: { connections: number } } };
    expect(() => MetricsDtoSchema.parse(m)).not.toThrow();
    expect(m).toMatchObject({ workers: { total: 1, online: 1, stale: 0, draining: 0 }, queue: { queued: 0, concurrency: 0 } });
    // the host wires a metrics registry, so the runtime block and the
    // pull-based heartbeat age are present.
    expect(typeof m.workers.heartbeatAgeMaxMs).toBe("number");
    expect(m.runtime?.sse.connections).toBe(0);
  });

  it("renders Prometheus text on Accept: text/plain", async () => {
    const res = await fetch(`${base}/api/metrics`, { headers: { accept: "text/plain" } });
    expect(res.headers.get("content-type")).toContain("text/plain");
    const text = await res.text();
    expect(text).toContain("flowwright_workers_total 1");
    expect(text).toContain('flowwright_workers{status="online"} 1');
    // series.
    expect(text).toContain("flowwright_worker_heartbeat_age_ms");
    expect(text).toContain("flowwright_event_appends_total");
    expect(text).toContain("flowwright_sse_connections 0");
  });
});

describe("request/run correlation", () => {
  it("stamps an x-request-id header on responses", async () => {
    const res = await fetch(`${base}/api/metrics`);
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  it("honors an inbound x-request-id as the correlation id", async () => {
    const res = await fetch(`${base}/api/metrics`, { headers: { "x-request-id": "corr-123" } });
    expect(res.headers.get("x-request-id")).toBe("corr-123");
  });

  it("logs run.queued and the request completion under the same request id", async () => {
    // No content-type (empty-body trigger): Fastify's json parser would 400 it.
    const res = await fetch(`${base}/api/projects/p1/run`, { method: "POST" });
    expect(res.status).toBe(202);

    await waitFor(() => logs.some((l) => l.msg === "run.queued") && logs.some((l) => l.msg === "request"));
    const queued = logs.find((l) => l.msg === "run.queued")!;
    expect(queued).toMatchObject({ runId: "run-1", projectId: "p1" });
    expect(typeof queued.reqId).toBe("string");

    const request = logs.find((l) => l.msg === "request" && l.reqId === queued.reqId);
    expect(request).toMatchObject({ method: "POST", status: 202 });
    expect(request?.path).toContain("/api/projects/p1/run");
  });
});
