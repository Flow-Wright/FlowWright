/**
 * Execution-coupled / raw-body routes on the Nest host: run upload (IR),
 * project-run trigger, and inbound webhooks with raw-body HMAC verification.
 * The Nest host is created with `rawBody: true` so the exact provider bytes are
 * available for the signature while `@Body()` still works for mutation
 * controllers. We drive it via Fastify `inject`.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyInstance } from "fastify";
import { pipeline, stage, sh, buildExecutionPlan } from "@flowwright/core";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createTokenAuthProvider, hashToken, type ServiceContext } from "@flowwright/control-plane";
import { AppModule } from "../src/app.module.js";

const TOK = { admin: "fw_admin", viewer: "fw_viewer" };
const SECRET = "s3cret";

let work: string;
let store: RunStore;
let app: NestFastifyApplication | undefined;

async function boot(opts: { webhookSecret?: string } = {}): Promise<FastifyInstance> {
  store.addUser({ id: "u-a", name: "alice", tokenHash: hashToken(TOK.admin), role: "admin", createdAt: 1 });
  store.addUser({ id: "u-v", name: "carol", tokenHash: hashToken(TOK.viewer), role: "viewer", createdAt: 2 });
  const ctx: ServiceContext = { store, logsRoot: join(work, "runs"), cwd: work, env: {}, genId: () => `srv-${Math.floor(performance.now())}` };
  app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot({ store, auth: createTokenAuthProvider({ store }), info: { startedAt: Date.now(), version: "9.9.9" }, ctx, ...(opts.webhookSecret !== undefined ? { webhookSecret: opts.webhookSecret } : {}) }),
    new FastifyAdapter(),
    { logger: false, rawBody: true },
  );
  await app.init();
  return app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
}

const json = (t?: string): Record<string, string> => ({ "content-type": "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}) });

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-ingest-"));
  store = await openRunStore(join(work, "state.db"));
});

afterEach(async () => {
  if (app) await app.close();
  app = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("nest ingest: upload / project-run / webhooks", () => {
  it("uploads and executes an IR (sync), gated by run:trigger", async () => {
    const f = await boot();
    const plan = await buildExecutionPlan(pipeline({ name: "remote", stages: [stage("Run", async () => void (await sh.raw("echo hi")))] }));
    const payload = JSON.stringify({ plan });

    expect((await f.inject({ method: "POST", url: "/api/runs", headers: json(TOK.viewer), payload })).statusCode).toBe(403);

    const res = await f.inject({ method: "POST", url: "/api/runs", headers: json(TOK.admin), payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "success", exitCode: 0 });
    // The IR was persisted (replayable) under the returned run id.
    const runId = (res.json() as { runId: string }).runId;
    expect(store.getRunPlan(runId)).not.toBeNull();
  });

  it("streams an uploaded run live over SSE", async () => {
    const f = await boot();
    const plan = await buildExecutionPlan(pipeline({ name: "remote", stages: [stage("Run", async () => void (await sh.raw("echo hi")))] }));
    const res = await f.inject({ method: "POST", url: "/api/runs", headers: { ...json(TOK.admin), accept: "text/event-stream" }, payload: JSON.stringify({ plan }) });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.body).toContain("run.accepted");
    expect(res.body).toContain("run.result");
  });

  it("project run is gated and 404s a missing project", async () => {
    const f = await boot();
    // No JSON content-type: the trigger carries no body, and Fastify's parser
    // would 400 an empty application/json body before the guard runs.
    const bearer = (t: string): Record<string, string> => ({ authorization: `Bearer ${t}` });
    expect((await f.inject({ method: "POST", url: "/api/projects/missing/run", headers: bearer(TOK.viewer) })).statusCode).toBe(404);
    const res = await f.inject({ method: "POST", url: "/api/projects/missing/run", headers: bearer(TOK.admin) });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "project not found" });
  });

  it("verifies a webhook's raw-body HMAC signature", async () => {
    const f = await boot({ webhookSecret: SECRET });
    const body = JSON.stringify({ ref: "refs/heads/main", repository: { clone_url: "https://github.com/acme/app.git" } });
    const sig = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
    const hdr = (s: string): Record<string, string> => ({ "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": s });

    // Valid signature, no project matches that repo → 202 with an empty trigger list.
    const ok = await f.inject({ method: "POST", url: "/api/webhooks/github", headers: hdr(sig), payload: body });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toMatchObject({ triggered: [], branch: "main" });

    // Tampered signature → 401.
    const bad = await f.inject({ method: "POST", url: "/api/webhooks/github", headers: hdr("sha256=wrong"), payload: body });
    expect(bad.statusCode).toBe(401);

    // Unknown provider → 404.
    const unknown = await f.inject({ method: "POST", url: "/api/webhooks/bitbucket", headers: hdr(sig), payload: body });
    expect(unknown.statusCode).toBe(404);
  });

  it("webhooks are 404 when no secret is configured", async () => {
    const f = await boot(); // no webhookSecret
    const body = JSON.stringify({ ref: "refs/heads/main", repository: { clone_url: "https://github.com/acme/app.git" } });
    const res = await f.inject({ method: "POST", url: "/api/webhooks/github", headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": "sha256=x" }, payload: body });
    expect(res.statusCode).toBe(404);
  });
});
