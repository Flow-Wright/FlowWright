/**
 * With a composed execution plane (queue + scheduler + GC), the Nest host
 * enqueues project runs/retries (202 queued) instead of executing inline.
 * `composeExecution` is the shared framework-independent wiring. Workers are 0
 * here, so enqueued runs stay queued and the response can be asserted cleanly.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyInstance } from "fastify";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { composeExecution, createTokenAuthProvider, hashToken, type ExecutionPlane, type ServiceContext } from "@flowwright/control-plane";
import { AppModule } from "../src/app.module.js";

const ADMIN = "fw_admin";

let work: string;
let store: RunStore;
let exec: ExecutionPlane;
let app: NestFastifyApplication;
let f: FastifyInstance;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-exec-"));
  store = await openRunStore(join(work, "state.db"));
  store.addUser({ id: "u-a", name: "alice", tokenHash: hashToken(ADMIN), role: "admin", createdAt: 1 });
  store.addProject({ id: "proj-1", workspaceId: "ws-default", slug: "p", name: "app", repo: "https://example.test/app.git", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });

  const logsRoot = join(work, "runs");
  // workers: 0 → execution delegated to `flow worker`; enqueued runs stay queued.
  exec = await composeExecution({ store, logsRoot, cwd: work, env: {}, workers: 0 });
  const ctx: ServiceContext = { store, logsRoot, cwd: work, env: {}, genId: () => "srv-test", queue: exec.queue };
  app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot({ store, auth: createTokenAuthProvider({ store }), info: { startedAt: Date.now(), version: "9.9.9" }, ctx }),
    new FastifyAdapter(),
    { logger: false },
  );
  await app.init();
  f = app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
});

afterEach(async () => {
  await app.close();
  await exec.shutdown();
  store.close();
  await rm(work, { recursive: true, force: true });
});

const bearer = (t: string): Record<string, string> => ({ authorization: `Bearer ${t}` });

describe("nest host with composed execution", () => {
  it("enqueues a project run (202 queued) instead of executing inline", async () => {
    const res = await f.inject({ method: "POST", url: "/api/projects/proj-1/run", headers: bearer(ADMIN) });
    expect(res.statusCode).toBe(202);
    const body = res.json() as { runId: string; status: string };
    expect(body.status).toBe("queued");
    // The run is persisted as queued on the shared store.
    expect((await store.getRun(body.runId))?.status).toBe("queued");
  });

  it("retries a project run by enqueuing a new queued run", async () => {
    const first = (await f.inject({ method: "POST", url: "/api/projects/proj-1/run", headers: bearer(ADMIN) })).json() as { runId: string };
    const res = await f.inject({ method: "POST", url: `/api/runs/${first.runId}/retry`, headers: bearer(ADMIN) });
    expect(res.statusCode).toBe(202);
    const body = res.json() as { runId: string; status: string };
    expect(body.status).toBe("queued");
    expect(body.runId).not.toBe(first.runId);
    expect((await store.getRun(body.runId))?.status).toBe("queued");
  });

  it("reports the queued runs in queue stats", async () => {
    await f.inject({ method: "POST", url: "/api/projects/proj-1/run", headers: bearer(ADMIN) });
    const stats = (await f.inject({ method: "GET", url: "/api/queue", headers: bearer(ADMIN) })).json() as { queued: number; concurrency: number };
    expect(stats.queued).toBeGreaterThanOrEqual(1);
    expect(stats.concurrency).toBe(0);
  });
});
