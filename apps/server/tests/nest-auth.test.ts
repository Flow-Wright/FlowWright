/**
 * Protected routes declare a permission and the guards enforce 401/403
 * semantics. We cover the full matrix — open server, invalid token, viewer,
 * member, admin — against the gated `/api/audit` route, and confirm public read
 * routes stay open regardless of token validity.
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
import { createTokenAuthProvider, hashToken, type ServiceContext } from "@flowwright/control-plane";
import { AppModule } from "../src/app.module.js";

const TOK = { admin: "fw_admin", member: "fw_member", viewer: "fw_viewer" };

let work: string;
let store: RunStore;
let app: NestFastifyApplication | undefined;

async function boot(opts: { withUsers?: boolean; mode?: "required" | "disabled" } = {}): Promise<FastifyInstance> {
  if (opts.withUsers) {
    store.addUser({ id: "u-a", name: "alice", tokenHash: hashToken(TOK.admin), role: "admin", createdAt: 1 });
    store.addUser({ id: "u-m", name: "bob", tokenHash: hashToken(TOK.member), role: "member", createdAt: 2 });
    store.addUser({ id: "u-v", name: "carol", tokenHash: hashToken(TOK.viewer), role: "viewer", createdAt: 3 });
  }
  store.appendAudit({ at: 1, actor: "anonymous", action: "project.archive", target: "proj-1", details: JSON.stringify({ archived: true }) });
  const ctx: ServiceContext = { store, logsRoot: join(work, "runs"), env: {}, genId: () => "srv-test" };
  app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot({ store, auth: createTokenAuthProvider({ store, mode: opts.mode ?? "required" }), info: { startedAt: Date.now(), version: "9.9.9" }, ctx }),
    new FastifyAdapter(),
    { logger: false },
  );
  await app.init();
  return app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
}

const auth = (t?: string): Record<string, string> => (t ? { authorization: `Bearer ${t}` } : {});

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-nestauth-"));
  store = await openRunStore(join(work, "state.db"));
});

afterEach(async () => {
  if (app) await app.close();
  app = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("nest guards", () => {
  it("gates /api/audit by audit:read across the role matrix", async () => {
    const f = await boot({ withUsers: true });
    const status = async (t?: string): Promise<number> => (await f.inject({ method: "GET", url: "/api/audit", headers: auth(t) })).statusCode;
    expect(await status()).toBe(401); // no token
    expect(await status("nope")).toBe(401); // invalid token
    expect(await status(TOK.viewer)).toBe(403);
    expect(await status(TOK.member)).toBe(403);
    expect(await status(TOK.admin)).toBe(200);
  });

  it("returns the legacy 403 body shape (error/need/role)", async () => {
    const f = await boot({ withUsers: true });
    const res = await f.inject({ method: "GET", url: "/api/audit", headers: auth(TOK.viewer) });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "forbidden", need: "audit:read", role: "viewer" });
  });

  it("serves the audit log to an admin", async () => {
    const f = await boot({ withUsers: true });
    const res = await f.inject({ method: "GET", url: "/api/audit", headers: auth(TOK.admin) });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Array<{ action: string }>)[0]?.action).toBe("project.archive");
  });

  it("treats an explicitly disabled server as an implicit admin", async () => {
    const f = await boot({ withUsers: false, mode: "disabled" });
    const res = await f.inject({ method: "GET", url: "/api/audit" });
    expect(res.statusCode).toBe(200);
  });

  it("gates reads behind authentication on a configured server, but keeps health/me public", async () => {
    const f = await boot({ withUsers: true });
    // An invalid/absent token yields no principal, so a read is 401, but any
    // authenticated reader (viewer) may read.
    expect((await f.inject({ method: "GET", url: "/api/projects", headers: auth("nope") })).statusCode).toBe(401);
    expect((await f.inject({ method: "GET", url: "/api/projects" })).statusCode).toBe(401);
    expect((await f.inject({ method: "GET", url: "/api/projects", headers: auth(TOK.viewer) })).statusCode).toBe(200);
    // Public routes stay reachable without a principal: health is open, and /api/me
    // is not blocked by the guard — it reports the unauthorized state itself (401).
    expect((await f.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
    expect((await f.inject({ method: "GET", url: "/api/me", headers: auth(TOK.viewer) })).statusCode).toBe(200);
  });
});
