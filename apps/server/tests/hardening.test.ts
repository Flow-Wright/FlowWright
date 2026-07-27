import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { startTestServer, type TestServer } from "./start-server.js";

let dir: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-hard-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(dir, { recursive: true, force: true });
});

async function start(maxBodyBytes?: number): Promise<void> {
  srv = await startTestServer({ store, logsRoot: join(dir, "runs"), ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}) });
  base = srv.base;
}

describe("request bounds", () => {
  it("rejects an over-sized upload body with 413", async () => {
    await start(100); // 100-byte cap
    const res = await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(500) });
    expect(res.status).toBe(413);
    // Nest/Fastify 413 shape is `{ statusCode, message }` (the legacy host used
    // `{ error }`); the "too large" message is preserved, so assert on it.
    expect(((await res.json()) as { message: string }).message).toMatch(/too large/);
  });

  it("accepts a body within the bound", async () => {
    await start(10_000);
    // invalid JSON but within bounds → 400, not 413
    const res = await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    expect(res.status).toBe(400);
  });
});

describe("database backup", () => {
  it("streams a consistent, reopenable snapshot", async () => {
    store.startRun({ id: "r1", pipeline: "p", startedAt: 1 });
    store.finishRun("r1", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
    store.addProject({ id: "p1", workspaceId: "ws-default", slug: "p", name: "app", repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
    await start();

    const res = await fetch(`${base}/api/admin/backup`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain('filename="flowwright-backup.db"');
    const snapshot = join(dir, "snapshot.db");
    await writeFile(snapshot, Buffer.from(await res.arrayBuffer()));

    const restored = await openRunStore(snapshot);
    try {
      expect((await restored.getRun("r1"))).toMatchObject({ id: "r1", status: "success" });
      expect((await restored.getProject("p1"))?.name).toBe("app");
    } finally {
      restored.close();
    }
  });

  it("answers 501 when the store has no in-process snapshot, without a zero-byte 200", async () => {
    // The PostgreSQL store rejects here. This used to be an unawaited promise: the
    // 200 and the attachment header had already gone out, so the caller downloaded
    // an empty file that looked like a backup — and the rejection went unhandled.
    const rejects = new Proxy(store, {
      get: (t, k) => (k === "backup" ? () => Promise.reject(new Error("use pg_dump or pg_basebackup")) : Reflect.get(t, k)),
    }) as RunStore;
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      srv = await startTestServer({ store: rejects, logsRoot: join(dir, "runs") });
      const res = await fetch(`${srv.base}/api/admin/backup`);
      expect(res.status).toBe(501);
      expect(JSON.stringify(await res.json())).toContain("pg_dump");
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("recovery: worker loss does not lose or duplicate a run", () => {
  it("requeues an expired lease and completes the run exactly once", async () => {
    await start();
    // A project run is enqueued and claimed by worker A.
    store.enqueueRun({ id: "run-x", pipeline: "p", projectId: "p1", queuedAt: 0 });
    expect((await store.claimNextRun({ workerId: "A", labels: [], capabilities: [], leaseMs: 1, now: 100 }))?.id).toBe("run-x");
    store.appendRunEvent({ runId: "run-x", type: "run.started", emittedAt: 100, workerId: "A", payload: {} });

    // Worker A dies; its lease (1ms) is now long past. The reaper requeues it.
    expect(await store.reapExpiredRuns(1000)).toBe(1);
    expect((await store.getRun("run-x"))?.status).toBe("queued"); // back in the queue, same id

    // Worker B claims and completes it.
    expect((await store.claimNextRun({ workerId: "B", labels: [], capabilities: [], leaseMs: 60_000, now: 2000 }))?.id).toBe("run-x");
    store.finishRun("run-x", { status: "success", exitCode: 0, finishedAt: 2100, durationMs: 100 });

    // Exactly one record, completed once — no duplicate, nothing lost.
    const runs = (await store.listRuns(100)).filter((r) => r.id === "run-x");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "success", workerId: "B" });
    // The durable event log survived the requeue.
    expect((await store.getRunEvents("run-x")).some((e) => e.type === "run.started")).toBe(true);
  });
});
