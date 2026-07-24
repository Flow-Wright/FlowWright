/**
 * Mutating routes are permission-gated by the guard, return contract-compatible
 * responses with the expected status codes, and record audit events including
 * the caller's actor. We drive the Nest host via Fastify `inject`.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyInstance } from "fastify";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createTokenAuthProvider, hashToken, type ServiceContext } from "@flowwright/control-plane";
import { AppModule } from "../src/app.module.js";

const TOK = { admin: "fw_admin", member: "fw_member", viewer: "fw_viewer" };

let work: string;
let store: RunStore;
let app: NestFastifyApplication | undefined;

async function boot(opts: { withUsers?: boolean; secret?: boolean; mode?: "required" | "disabled" } = {}): Promise<FastifyInstance> {
  if (opts.withUsers) {
    store.addUser({ id: "u-a", name: "alice", tokenHash: hashToken(TOK.admin), role: "admin", createdAt: 1 });
    store.addUser({ id: "u-m", name: "bob", tokenHash: hashToken(TOK.member), role: "member", createdAt: 2 });
    store.addUser({ id: "u-v", name: "carol", tokenHash: hashToken(TOK.viewer), role: "viewer", createdAt: 3 });
  }
  const ctx: ServiceContext = {
    store,
    logsRoot: join(work, "runs"),
    env: {},
    genId: () => `srv-${randomBytes(3).toString("hex")}`,
    ...(opts.secret ? { secretKey: randomBytes(32) } : {}),
  };
  app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot({ store, auth: createTokenAuthProvider({ store, mode: opts.mode ?? "required" }), info: { startedAt: Date.now(), version: "9.9.9" }, ctx }),
    new FastifyAdapter(),
    { logger: false },
  );
  await app.init();
  return app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
}

const hdr = (t?: string): Record<string, string> => ({ "content-type": "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}) });

async function auditActions(f: FastifyInstance): Promise<Array<{ action: string; actor: string; target: string; details?: unknown }>> {
  const res = await f.inject({ method: "GET", url: "/api/audit", headers: hdr(TOK.admin) });
  return res.json() as Array<{ action: string; actor: string; target: string; details?: unknown }>;
}

const NEW_PROJECT = JSON.stringify({ name: "app", repo: "https://example.test/app.git" });

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-nestmut-"));
  store = await openRunStore(join(work, "state.db"));
});

afterEach(async () => {
  if (app) await app.close();
  app = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("nest mutations", () => {
  it("create project: 201, contract body, audit with actor", async () => {
    const f = await boot({ withUsers: true });
    const res = await f.inject({ method: "POST", url: "/api/projects", headers: hdr(TOK.admin), payload: NEW_PROJECT });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; name: string };
    expect(body).toMatchObject({ name: "app" });
    const audit = await auditActions(f);
    expect(audit.find((a) => a.action === "project.create")).toMatchObject({ actor: "alice", target: body.id });
  });

  it("hides the default workspace from non-members when creating a project", async () => {
    const f = await boot({ withUsers: true });
    const code = async (t?: string): Promise<number> => (await f.inject({ method: "POST", url: "/api/projects", headers: hdr(t), payload: NEW_PROJECT })).statusCode;
    expect(await code()).toBe(401);
    expect(await code(TOK.viewer)).toBe(404);
    expect(await code(TOK.member)).toBe(404);
    expect(await code(TOK.admin)).toBe(201);
  });

  it("scopes the workspace-qualified Projects API and rejects nested-id mismatches", async () => {
    const f = await boot({ withUsers: true });
    const workspace = (id: string, slug: string) => ({ id, slug, name: slug, createdAt: 1, archived: false, maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null });
    await store.addWorkspace(workspace("ws-a", "team-a"));
    await store.addWorkspace(workspace("ws-b", "team-b"));
    await store.setWorkspaceMember({ workspaceId: "ws-a", userId: "u-m", role: "workspace_member", createdAt: 1 });
    await store.setWorkspaceMember({ workspaceId: "ws-a", userId: "u-v", role: "workspace_viewer", createdAt: 1 });

    const createdA = await f.inject({ method: "POST", url: "/api/workspaces/ws-a/projects", headers: hdr(TOK.admin), payload: NEW_PROJECT });
    expect(createdA.statusCode).toBe(201);
    expect(createdA.json()).toMatchObject({ workspaceId: "ws-a", name: "app" });
    const projectA = (createdA.json() as { id: string }).id;
    const createdB = await f.inject({ method: "POST", url: "/api/workspaces/ws-b/projects", headers: hdr(TOK.admin), payload: JSON.stringify({ name: "other", repo: "r" }) });
    const projectB = (createdB.json() as { id: string }).id;

    expect((await f.inject({ method: "GET", url: "/api/workspaces/ws-a/projects", headers: hdr(TOK.member) })).json()).toMatchObject({ items: [{ id: projectA }], nextCursor: null });
    expect((await f.inject({ method: "POST", url: "/api/workspaces/ws-a/projects", headers: hdr(TOK.member), payload: NEW_PROJECT })).statusCode).toBe(403);
    expect((await f.inject({ method: "GET", url: `/api/workspaces/ws-a/projects/${projectA}`, headers: hdr(TOK.viewer) })).statusCode).toBe(200);
    expect((await f.inject({ method: "GET", url: `/api/workspaces/ws-a/projects/${projectB}`, headers: hdr(TOK.admin) })).statusCode).toBe(404);
    expect((await f.inject({ method: "POST", url: "/api/workspaces/ws-a/projects", headers: hdr(TOK.admin), payload: JSON.stringify({ name: "bad", repo: "r", workspaceId: "ws-b" }) })).statusCode).toBe(400);

    await store.startRun({ id: "run-a", pipeline: "app", projectId: projectA, startedAt: 1 });
    expect((await f.inject({ method: "GET", url: "/api/runs/run-a", headers: hdr(TOK.viewer) })).statusCode).toBe(200);
    expect((await f.inject({ method: "POST", url: "/api/runs/run-a/cancel", headers: hdr(TOK.viewer), payload: "{}" })).statusCode).toBe(403);
    expect((await f.inject({ method: "POST", url: "/api/runs/run-a/cancel", headers: hdr(TOK.member), payload: "{}" })).statusCode).toBe(200);

    await store.createCredential({ id: "cred-a", name: "A", type: "secretText", scopeKind: "workspace", scopeRef: "ws-a", provider: "builtin", valueEnc: "x", createdAt: 1 });
    await store.createCredential({ id: "cred-b", name: "B", type: "secretText", scopeKind: "workspace", scopeRef: "ws-b", provider: "builtin", valueEnc: "x", createdAt: 1 });
    expect((await f.inject({ method: "GET", url: "/api/credentials", headers: hdr(TOK.member) })).json()).toEqual([]);
    await store.setWorkspaceMember({ workspaceId: "ws-a", userId: "u-m", role: "workspace_admin", createdAt: 1 });
    expect((await f.inject({ method: "GET", url: "/api/credentials", headers: hdr(TOK.member) })).json()).toMatchObject([{ id: "cred-a" }]);
    expect((await f.inject({ method: "GET", url: "/api/credentials/cred-b", headers: hdr(TOK.member) })).statusCode).toBe(404);

    await store.setWorkspaceArchived("ws-a", true);
    expect((await f.inject({ method: "GET", url: `/api/workspaces/ws-a/projects/${projectA}`, headers: hdr(TOK.viewer) })).statusCode).toBe(200);
    expect((await f.inject({ method: "POST", url: "/api/workspaces/ws-a/projects", headers: hdr(TOK.admin), payload: NEW_PROJECT })).statusCode).toBe(403);
    expect((await f.inject({ method: "POST", url: `/api/workspaces/ws-a/projects/${projectA}/run`, headers: { authorization: `Bearer ${TOK.admin}` } })).statusCode).toBe(403);
    await store.startRun({ id: "run-archived", pipeline: "app", projectId: projectA, startedAt: 2 });
    expect((await f.inject({ method: "POST", url: "/api/runs/run-archived/cancel", headers: hdr(TOK.member), payload: "{}" })).statusCode).toBe(403);

    await store.startRun({ id: "run-b", pipeline: "other", projectId: projectB, startedAt: 1 });
    expect((await f.inject({ method: "GET", url: "/api/runs/run-b", headers: hdr(TOK.member) })).statusCode).toBe(404);
    expect((await f.inject({ method: "GET", url: "/api/runs/run-b/events", headers: hdr(TOK.member) })).statusCode).toBe(404);
    expect((await f.inject({ method: "GET", url: "/api/runs/run-b/logs/download", headers: hdr(TOK.member) })).statusCode).toBe(404);
    expect((await f.inject({ method: "GET", url: "/api/runs/run-b/artifacts", headers: hdr(TOK.member) })).statusCode).toBe(404);
    expect((await f.inject({ method: "POST", url: "/api/runs/run-b/cancel", headers: hdr(TOK.member), payload: "{}" })).statusCode).toBe(404);
    expect((await f.inject({ method: "GET", url: "/api/runs/run-b", headers: hdr(TOK.admin) })).statusCode).toBe(200);

    const legacy = await f.inject({ method: "GET", url: "/api/projects", headers: hdr(TOK.admin) });
    expect(legacy.headers.deprecation).toBe("true");
    expect(legacy.headers.link).toContain("/api/workspaces/{workspaceId}/projects");
  });

  it("update / archive / delete return 200 and audit", async () => {
    const f = await boot({ withUsers: true });
    const id = (((await f.inject({ method: "POST", url: "/api/projects", headers: hdr(TOK.admin), payload: NEW_PROJECT })).json()) as { id: string }).id;

    const upd = await f.inject({ method: "PATCH", url: `/api/projects/${id}`, headers: hdr(TOK.admin), payload: JSON.stringify({ name: "app", repo: "https://example.test/app.git", branch: "main" }) });
    expect(upd.statusCode).toBe(200);
    const arch = await f.inject({ method: "POST", url: `/api/projects/${id}/archive`, headers: hdr(TOK.admin), payload: JSON.stringify({ archived: true }) });
    expect(arch.statusCode).toBe(200);
    const del = await f.inject({ method: "DELETE", url: `/api/projects/${id}`, headers: { authorization: `Bearer ${TOK.admin}` } });
    expect(del.statusCode).toBe(200);

    const actions = (await auditActions(f)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["project.create", "project.update", "project.delete"]));
  });

  it("worker drain/remove are gated and return 200", async () => {
    const f = await boot({ withUsers: true });
    store.registerWorker({ id: "w1", host: "h", pid: 1, concurrency: 2, labels: [], capabilities: [], version: "0.1.0", protocol: 1, startedAt: 1, lastSeen: 2 });
    expect((await f.inject({ method: "POST", url: "/api/workers/w1/drain", headers: hdr(TOK.viewer), payload: "{}" })).statusCode).toBe(403);
    expect((await f.inject({ method: "POST", url: "/api/workers/w1/drain", headers: hdr(TOK.admin), payload: JSON.stringify({ draining: true }) })).statusCode).toBe(200);
    expect((await f.inject({ method: "DELETE", url: "/api/workers/w1", headers: { authorization: `Bearer ${TOK.admin}` } })).statusCode).toBe(200);
  });

  it("gc returns a 200 report and records an audit event", async () => {
    const f = await boot({ withUsers: true });
    const res = await f.inject({ method: "POST", url: "/api/admin/gc", headers: hdr(TOK.admin), payload: "{}" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ prunedRuns: 0 });
    expect((await auditActions(f)).some((a) => a.action === "gc.run")).toBe(true);
  });

  it("an open server records mutations under the 'anonymous' actor", async () => {
    const f = await boot({ withUsers: false, mode: "disabled" });
    const res = await f.inject({ method: "POST", url: "/api/projects", headers: hdr(), payload: NEW_PROJECT });
    expect(res.statusCode).toBe(201);
    const create = (await auditActions(f)).find((a) => a.action === "project.create");
    expect(create?.actor).toBe("anonymous");
  });
});
