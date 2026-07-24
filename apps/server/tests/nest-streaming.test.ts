/**
 * Byte-level HTTP surface served by the Nest host: static web app + SPA
 * fallback, SSE live events, log download / stage-log paging, artifact download
 * (+ tar), DB backup, and replay/retry. We execute a real run to populate the
 * store, then drive the Nest host via Fastify `inject`.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyInstance } from "fastify";
import { pipeline, stage, sh, buildExecutionPlan } from "@flowwright/core";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createTokenAuthProvider, hashToken, isTerminal, type ServiceContext } from "@flowwright/control-plane";
import { AppModule } from "../src/app.module.js";
import { startTestServer, type TestServer } from "./start-server.js";

let dir: string;
let webRoot: string;
let store: RunStore;
let seed: TestServer;
let app: NestFastifyApplication;
let f: FastifyInstance;
let runId: string;

const ADMIN = "fw_admin";
const VIEWER = "fw_viewer";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-stream-"));
  const logsRoot = join(dir, "runs");
  store = await openRunStore(join(dir, "state.db"));
  store.addUser({ id: "u-a", name: "alice", tokenHash: hashToken(ADMIN), role: "admin", createdAt: 1 });
  store.addUser({ id: "u-v", name: "carol", tokenHash: hashToken(VIEWER), role: "viewer", createdAt: 2 });

  // A built web app to serve statically.
  webRoot = join(dir, "web");
  await mkdir(join(webRoot, "assets"), { recursive: true });
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>FlowWright</title>");
  await writeFile(join(webRoot, "assets", "app.js"), `console.log('hi');${" ".repeat(2048)}`);

  // Execute a real run (uploaded IR runs inline) to populate stages/events/logs.
  seed = await startTestServer({ store, logsRoot, cwd: dir });
  const plan = await buildExecutionPlan(pipeline({ name: "remote", stages: [stage("Run", async () => void (await sh.raw("echo hello")))] }));
  runId = (((await (await fetch(`${seed.base}/api/runs`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ plan }) })).json())) as { runId: string }).runId;

  // Seed one artifact (bytes on disk + store row).
  const content = Buffer.from("artifact-bytes");
  const artDir = join(logsRoot, runId, "artifacts");
  await mkdir(artDir, { recursive: true });
  await writeFile(join(artDir, "report.txt"), content);
  const stageId = (await store.getStages(runId))[0]?.stageId ?? "stage";
  store.addArtifact({ runId, stageId, name: "report.txt", sizeBytes: content.length, sha256: createHash("sha256").update(content).digest("hex"), createdAt: 1 });

  const ctx: ServiceContext = { store, logsRoot, env: {}, genId: () => "srv-test" };
  app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot({ store, auth: createTokenAuthProvider({ store }), info: { startedAt: Date.now(), version: "9.9.9" }, ctx, webRoot }),
    new FastifyAdapter(),
    { logger: false },
  );
  await app.init();
  f = app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
});

afterEach(async () => {
  await app.close();
  await seed.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
});

const auth = (t?: string): Record<string, string> => (t ? { authorization: `Bearer ${t}` } : {});

/** Poll until a run reaches a terminal state. Used to let a background execution
 * (e.g. replay) finish *inside* the test, so it can't race afterEach closing the
 * store / removing the temp dir — the source of intermittent failures under load. */
async function waitForTerminal(runId: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (isTerminal((await store.getRun(runId))?.status ?? "queued")) return;
    if (Date.now() - start > timeoutMs) throw new Error(`run ${runId} did not finish (status ${(await store.getRun(runId))?.status})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("nest streaming/static", () => {
  it("serves the static web app and SPA fallback", async () => {
    const index = await f.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["content-type"]).toContain("text/html");
    expect(index.body).toContain("FlowWright");

    const asset = await f.inject({ method: "GET", url: "/assets/app.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toContain("console.log");
    expect(asset.headers["cache-control"]).toContain("immutable");
    expect(asset.headers.etag).toBeDefined();

    const unchanged = await f.inject({ method: "GET", url: "/assets/app.js", headers: { "if-none-match": String(asset.headers.etag) } });
    expect(unchanged.statusCode).toBe(304);

    // Unknown non-API route → SPA fallback to index.html.
    const spa = await f.inject({ method: "GET", url: "/runs/abc" });
    expect(spa.statusCode).toBe(200);
    expect(spa.body).toContain("FlowWright");
  });

  it("streams live run events as SSE", async () => {
    const res = await f.inject({ method: "GET", url: `/api/runs/${runId}/events`, headers: { accept: "text/event-stream", ...auth(ADMIN) } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.body).toContain("event: done");
  });

  it("gates the live event stream behind run:read", async () => {
    // Configured server: an unauthenticated client cannot stream a run's events.
    const anon = await f.inject({ method: "GET", url: `/api/runs/${runId}/events`, headers: { accept: "text/event-stream" } });
    expect(anon.statusCode).toBe(401);
    // Uploaded runs have no workspace and are intentionally invisible to
    // non-instance-admin users.
    const reader = await f.inject({ method: "GET", url: `/api/runs/${runId}/events`, headers: { accept: "text/event-stream", ...auth(VIEWER) } });
    expect(reader.statusCode).toBe(404);
    expect((await f.inject({ method: "GET", url: `/api/runs/${runId}/events`, headers: { accept: "text/event-stream", ...auth(ADMIN) } })).statusCode).toBe(200);
    // The poll (JSON) fallback is gated the same way.
    expect((await f.inject({ method: "GET", url: `/api/runs/${runId}/events` })).statusCode).toBe(401);
  });

  it("downloads whole-run logs and pages a stage log", async () => {
    expect((await f.inject({ method: "GET", url: `/api/runs/${runId}/logs/download`, headers: auth(VIEWER) })).statusCode).toBe(404);
    const dl = await f.inject({ method: "GET", url: `/api/runs/${runId}/logs/download`, headers: auth(ADMIN) });
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toContain("hello");

    const stageId = (await store.getStages(runId))[0]!.stageId;
    const page = await f.inject({ method: "GET", url: `/api/runs/${runId}/stages/${stageId}/log`, headers: auth(ADMIN) });
    expect(page.statusCode).toBe(200);
    expect(() => JSON.parse(page.body)).not.toThrow();
  });

  it("downloads an artifact file and a tar of all artifacts", async () => {
    expect((await f.inject({ method: "GET", url: `/api/runs/${runId}/artifacts/report.txt`, headers: auth(VIEWER) })).statusCode).toBe(404);
    const file = await f.inject({ method: "GET", url: `/api/runs/${runId}/artifacts/report.txt`, headers: auth(ADMIN) });
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-disposition"]).toContain("report.txt");
    expect(file.body).toBe("artifact-bytes");

    const tar = await f.inject({ method: "GET", url: `/api/runs/${runId}/artifacts.tgz`, headers: auth(ADMIN) });
    expect(tar.statusCode).toBe(200);
    expect(tar.headers["content-type"]).toContain("gzip");
    expect(tar.rawPayload.length).toBeGreaterThan(0);

    const missing = await f.inject({ method: "GET", url: `/api/runs/${runId}/artifacts/nope.txt`, headers: auth(ADMIN) });
    expect(missing.statusCode).toBe(404);
  });

  it("backup is admin-gated and streams the db snapshot", async () => {
    expect((await f.inject({ method: "GET", url: "/api/admin/backup", headers: auth(VIEWER) })).statusCode).toBe(403);
    const ok = await f.inject({ method: "GET", url: "/api/admin/backup", headers: auth(ADMIN) });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toContain("application/octet-stream");
    expect(ok.rawPayload.length).toBeGreaterThan(0);
  });

  it("replay returns 202 and is gated by run:retry", async () => {
    expect((await f.inject({ method: "POST", url: `/api/runs/${runId}/replay`, headers: auth(VIEWER) })).statusCode).toBe(404);
    const res = await f.inject({ method: "POST", url: `/api/runs/${runId}/replay`, headers: auth(ADMIN) });
    expect(res.statusCode).toBe(202);
    const body = res.json() as { runId: string; status: string };
    expect(body).toMatchObject({ status: "queued" });
    // Replay kicks off a background run; await its completion so it finishes before
    // afterEach tears the store/dir down (otherwise it races under parallel load).
    await waitForTerminal(body.runId);
  });

  it("an unknown API route is the legacy { error: not found } 404 (anon → 401)", async () => {
    // Authenticated: the fallback still produces the legacy not-found body.
    const res = await f.inject({ method: "GET", url: "/api/nope", headers: auth(VIEWER) });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not found" });
    // Anonymous on a configured server: gated before reaching the fallback.
    expect((await f.inject({ method: "GET", url: "/api/nope" })).statusCode).toBe(401);
  });
});
