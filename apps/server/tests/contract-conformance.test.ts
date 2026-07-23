import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline, stage, sh, buildExecutionPlan } from "@flowwright/core";
import { openRunStore, type ProjectRow, type RunStore } from "@flowwright/runtime";
import {
  AuditLogDtoSchema,
  MeDtoSchema,
  ProjectDetailDtoSchema,
  RunDetailDtoSchema,
  RunEventsPageDtoSchema,
  WorkerDetailDtoSchema,
  WorkerListDtoSchema,
} from "@flowwright/api-contract";
import { startTestServer, type TestServer } from "./start-server.js";

// The web app validates these response bodies against the same schemas in dev.
// Parsing real server output here makes any server/contract drift fail loudly
// in CI instead of producing a blank or crashed view in the browser.

let dir: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;

function project(over: Partial<ProjectRow> = {}): ProjectRow {
  return {
    id: "proj-1", workspaceId: "ws-default", name: "app", repo: "https://example.test/app.git", branch: null,
    file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [], ...over, slug: over.slug ?? (over.id ?? "proj-1"),
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-conformance-"));
  store = await openRunStore(join(dir, "state.db"));
  srv = await startTestServer({ store, logsRoot: join(dir, "runs"), cwd: dir });
  base = srv.base;
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(dir, { recursive: true, force: true });
});

async function json(path: string): Promise<unknown> {
  return (await fetch(`${base}${path}`)).json();
}

describe("server responses conform to the published schemas", () => {
  it("GET /api/me", async () => {
    const body = await json("/api/me");
    expect(() => MeDtoSchema.parse(body)).not.toThrow();
  });

  it("GET /api/projects/:id (ProjectDetailDto)", async () => {
    store.addProject(project());
    const body = await json("/api/projects/proj-1");
    expect(() => ProjectDetailDtoSchema.parse(body)).not.toThrow();
  });

  it("GET /api/workers (WorkerDto[])", async () => {
    store.registerWorker({ id: "w1", host: "h", pid: 123, concurrency: 2, labels: ["linux"], capabilities: [], version: "0.1.0", protocol: 1, startedAt: 1, lastSeen: 2 });
    const workers = WorkerListDtoSchema.parse(await json("/api/workers"));
    expect(workers[0]?.id).toBe("w1");
  });

  it("GET /api/workers/:id (WorkerDetailDto, 404 when unknown)", async () => {
    store.registerWorker({ id: "w1", host: "h", pid: 123, concurrency: 2, labels: ["linux"], capabilities: [], version: "0.1.0", protocol: 1, startedAt: 1, lastSeen: 2 });
    const detail = WorkerDetailDtoSchema.parse(await json("/api/workers/w1"));
    expect(detail.worker.id).toBe("w1");
    expect(Array.isArray(detail.runs)).toBe(true);
    expect((await fetch(`${base}/api/workers/does-not-exist`)).status).toBe(404);
  });

  it("GET /api/audit (AuditEventDto[])", async () => {
    store.appendAudit({ at: 1, actor: "anonymous", action: "project.archive", target: "proj-1", details: JSON.stringify({ archived: true }) });
    const log = AuditLogDtoSchema.parse(await json("/api/audit"));
    expect(log[0]?.action).toBe("project.archive");
  });

  it("GET /api/runs/:id (RunDetailDto) and its events page", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "remote", stages: [stage("Run", async () => void (await sh.raw("true")))] }));
    const up = (await (
      await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan }) })
    ).json()) as { runId: string };

    const detail = await json(`/api/runs/${up.runId}`);
    expect(() => RunDetailDtoSchema.parse(detail)).not.toThrow();
    const events = await json(`/api/runs/${up.runId}/events`);
    expect(() => RunEventsPageDtoSchema.parse(events)).not.toThrow();
  });
});
