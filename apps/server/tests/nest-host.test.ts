/**
 * The Nest host serves `/api/health`, `/healthz`, and `/api/me` with payloads
 * that conform to the existing `@flowwright/api-contract` DTOs, for both open and
 * authenticated servers. We drive the app via Fastify's in-process `inject`, so
 * the test is fast and port-free.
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
import { createTokenAuthProvider, hashPassword, hashToken, type AuthMode, type ServiceContext } from "@flowwright/control-plane";
import { HealthDtoSchema, MeDtoSchema } from "@flowwright/api-contract";
import { AppModule } from "../src/app.module.js";

let work: string;
let store: RunStore;
let app: NestFastifyApplication | undefined;

async function boot(opts: { authMode?: AuthMode } = {}): Promise<FastifyInstance> {
  const auth = createTokenAuthProvider({ store, mode: opts.authMode ?? "required" });
  const ctx: ServiceContext = { store, logsRoot: join(work, "runs"), env: {}, genId: () => "srv-test" };
  app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot({ store, auth, info: { startedAt: Date.now(), version: "9.9.9" }, ctx }),
    new FastifyAdapter(),
    { logger: false },
  );
  await app.init();
  return app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
}

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-nest-"));
  store = await openRunStore(join(work, "state.db"));
});

afterEach(async () => {
  if (app) await app.close();
  app = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("nest host", () => {
  it("serves /api/health and /healthz as a conformant HealthDto", async () => {
    const fastify = await boot();
    for (const url of ["/api/health", "/healthz"]) {
      const res = await fastify.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(() => HealthDtoSchema.parse(body)).not.toThrow();
      expect(body).toMatchObject({ status: "ok", version: "9.9.9", checks: { store: "ok" } });
    }
  });

  it("reports an open server as an implicit admin on /api/me", async () => {
    const fastify = await boot({ authMode: "disabled" }); // explicit open mode
    const res = await fastify.inject({ method: "GET", url: "/api/me" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(() => MeDtoSchema.parse(body)).not.toThrow();
    expect(body).toMatchObject({ open: true, role: "admin" });
    expect(body.permissions).toContain("users:admin");
  });

  it("authenticates /api/me by bearer token when identity is configured", async () => {
    store.addUser({ id: "u1", name: "bob", tokenHash: hashToken("good-tok"), role: "member", createdAt: 1 });
    const fastify = await boot();

    const anon = await fastify.inject({ method: "GET", url: "/api/me" });
    expect(anon.statusCode).toBe(401);

    const bad = await fastify.inject({ method: "GET", url: "/api/me", headers: { authorization: "Bearer nope" } });
    expect(bad.statusCode).toBe(401);

    const ok = await fastify.inject({ method: "GET", url: "/api/me", headers: { authorization: "Bearer good-tok" } });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(() => MeDtoSchema.parse(body)).not.toThrow();
    expect(body).toMatchObject({ authenticated: true, open: false, name: "bob", role: "member" });
    expect(body.permissions).toEqual(expect.arrayContaining(["run:trigger", "run:cancel"]));
    expect(body.permissions).not.toContain("project:create");
  });

  it("keeps disabled auth open even when users exist", async () => {
    store.addUser({ id: "u1", name: "bob", tokenHash: hashToken("good-tok"), role: "member", createdAt: 1 });
    const fastify = await boot({ authMode: "disabled" });

    const me = await fastify.inject({ method: "GET", url: "/api/me" });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ authenticated: false, open: true, role: "admin" });

    const audit = await fastify.inject({ method: "GET", url: "/api/audit" });
    expect(audit.statusCode).toBe(200);
  });

  it("does not fall back to open mode when auth is required", async () => {
    const fastify = await boot({ authMode: "required" });
    const me = await fastify.inject({ method: "GET", url: "/api/me" });
    expect(me.statusCode).toBe(401);

    const audit = await fastify.inject({ method: "GET", url: "/api/audit" });
    expect(audit.statusCode).toBe(401);
  });

  it("logs in with a password-backed browser session", async () => {
    store.addUser({ id: "u1", name: "bob", tokenHash: hashToken("api-tok"), passwordHash: hashPassword("correct horse battery"), role: "member", createdAt: 1 });
    const fastify = await boot({ authMode: "required" });

    const login = await fastify.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ name: "bob", password: "correct horse battery" }),
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers["set-cookie"]).toContain("fw_session=");
    expect(login.json()).toMatchObject({ status: "authenticated", me: { authenticated: true, name: "bob", role: "member" } });

    const me = await fastify.inject({ method: "GET", url: "/api/me", headers: { cookie: String(login.headers["set-cookie"]) } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ authenticated: true, name: "bob", role: "member" });
  });
});
