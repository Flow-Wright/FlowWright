/**
 * GET /api/config: a safe, non-secret server-config summary for the Settings
 * area. Asserts the facts are reported correctly across open/configured +
 * enabled-feature combinations, conform to the schema, and leak no secret values.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { ServerConfigDtoSchema, type ServerConfigDto } from "@flowwright/api-contract";
import { hashToken } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

let dir: string;
let store: RunStore;
let srv: TestServer | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-config-"));
  store = await openRunStore(join(dir, "state.db"));
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(dir, { recursive: true, force: true });
});

// /api/config is a gated read: open/disabled servers resolve the implicit admin;
// configured servers need a token.
const config = async (base: string, token?: string): Promise<Record<string, unknown>> =>
  (await fetch(`${base}/api/config`, token ? { headers: { authorization: `Bearer ${token}` } } : undefined)).json() as Promise<Record<string, unknown>>;

describe("GET /api/config", () => {
  it("reports an open server with nothing enabled", async () => {
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), workers: 0, authMode: "disabled" });
    const body = await config(srv.base);
    expect(() => ServerConfigDtoSchema.parse(body)).not.toThrow();
    expect(body).toMatchObject({
      auth: { mode: "disabled", configured: false, open: true, users: 0 },
      security: { webhookConfigured: false, secretKeyConfigured: false, rateLimitConfigured: false },
      runtime: { workersMode: "delegated", concurrency: 0, workerProtocol: 1 },
      // No retention limits set, so a sweep would prune nothing. This used to be
      // hardcoded true; the contrast with the quota case below is the point.
      retention: { gcAvailable: false },
    });
    expect(body.retention).not.toHaveProperty("artifactQuotaBytes");
  });

  it("reflects configured auth, enabled security features, and worker mode", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("tok"), role: "admin", createdAt: 1 });
    srv = await startTestServer({
      store,
      logsRoot: join(dir, "runs"),
      workers: 2,
      authMode: "required",
      secretKey: randomBytes(32),
      webhookSecret: "whsec",
      rateLimit: { limit: 100, windowMs: 60_000 },
      retention: { maxArtifactBytes: 5000 },
    });
    const body = await config(srv.base, "tok");
    expect(() => ServerConfigDtoSchema.parse(body)).not.toThrow();
    expect(body).toMatchObject({
      auth: { mode: "required", configured: true, open: false, users: 1 },
      security: { webhookConfigured: true, secretKeyConfigured: true, rateLimitConfigured: true },
      runtime: { workersMode: "in-process", concurrency: 2 },
      retention: { artifactQuotaBytes: 5000, gcAvailable: true },
    });
  });

  it("never leaks secret values", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("admintok"), role: "admin", createdAt: 1 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "required", secretKey: randomBytes(32), webhookSecret: "whsec-leak-check" });
    const res = await fetch(`${srv.base}/api/config`, { headers: { authorization: "Bearer admintok" } });
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ auth: { configured: true } });
    expect(text).not.toContain("whsec-leak-check");
  });

  it("lets an admin edit the artifact quota (settings:admin) and reports the effective value", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("admintok"), role: "admin", createdAt: 1 });
    store.addUser({ id: "u2", name: "carol", tokenHash: hashToken("viewtok"), role: "viewer", createdAt: 2 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "required" });
    const patch = (body: string, token?: string): Promise<Response> =>
      fetch(`${srv!.base}/api/config`, { method: "PATCH", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body });

    // Gated: anon → 401, viewer → 403.
    expect((await patch("{}")).status).toBe(401);
    expect((await patch("{}", "viewtok")).status).toBe(403);

    // Admin sets a 4 KiB quota; the PATCH response and a later GET both reflect it.
    const res = await patch(JSON.stringify({ retention: { artifactQuotaBytes: 4096 } }), "admintok");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { retention: { artifactQuotaBytes?: number } }).retention.artifactQuotaBytes).toBe(4096);
    expect((await config(srv.base, "admintok")).retention).toMatchObject({ artifactQuotaBytes: 4096 });

    // null → unlimited (the key is omitted).
    await patch(JSON.stringify({ retention: { artifactQuotaBytes: null } }), "admintok");
    expect((await config(srv.base, "admintok")).retention).not.toHaveProperty("artifactQuotaBytes");
  });

  it("lets an admin edit the rate limit live, reflected in /api/config", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("admintok"), role: "admin", createdAt: 1 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "required" });
    const patch = (body: string): Promise<Response> =>
      fetch(`${srv!.base}/api/config`, { method: "PATCH", headers: { "content-type": "application/json", authorization: "Bearer admintok" }, body });

    // Off by default; a high limit so the test's own requests aren't throttled.
    const security = async (): Promise<{ rateLimitConfigured: boolean; rateLimit?: unknown }> =>
      (await config(srv!.base, "admintok")).security as { rateLimitConfigured: boolean; rateLimit?: unknown };
    expect((await security()).rateLimitConfigured).toBe(false);
    const res = await patch(JSON.stringify({ rateLimit: { limit: 1000, windowMs: 5000 } }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { security: { rateLimitConfigured: boolean; rateLimit?: unknown } }).security)
      .toMatchObject({ rateLimitConfigured: true, rateLimit: { limit: 1000, windowMs: 5000 } });
    // The live limiter is the source of truth, so a fresh GET reflects it.
    expect(await security()).toMatchObject({ rateLimit: { limit: 1000, windowMs: 5000 } });

    // null disables it.
    await patch(JSON.stringify({ rateLimit: null }));
    const off = await security();
    expect(off.rateLimitConfigured).toBe(false);
    expect(off).not.toHaveProperty("rateLimit");
  });

  it("edits retention dimensions, log level, and worker concurrency (live)", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("admintok"), role: "admin", createdAt: 1 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "required" });
    const patch = (body: string): Promise<Response> =>
      fetch(`${srv!.base}/api/config`, { method: "PATCH", headers: { "content-type": "application/json", authorization: "Bearer admintok" }, body });
    const get = async (): Promise<ServerConfigDto> => (await config(srv!.base, "admintok")) as unknown as ServerConfigDto;

    // Full retention policy (all three dimensions).
    await patch(JSON.stringify({ retention: { keepPerProject: 5, maxAgeDays: 30, artifactQuotaBytes: 4096 } }));
    expect((await get()).retention).toMatchObject({ keepPerProject: 5, maxAgeDays: 30, artifactQuotaBytes: 4096 });

    // Log level.
    await patch(JSON.stringify({ logLevel: "debug" }));
    expect((await get()).runtime.logLevel).toBe("debug");

    // Worker concurrency, applied live to the pool (0 → 3 → 0 flips workersMode).
    expect((await get()).runtime).toMatchObject({ concurrency: 0, workersMode: "delegated" });
    await patch(JSON.stringify({ concurrency: 3 }));
    expect((await get()).runtime).toMatchObject({ concurrency: 3, workersMode: "in-process" });
    await patch(JSON.stringify({ concurrency: 0 }));
    expect((await get()).runtime).toMatchObject({ concurrency: 0, workersMode: "delegated" });
  });

  it("defaults the UI theme to dark/unenforced and lets an admin set + enforce it (settings:admin)", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("admintok"), role: "admin", createdAt: 1 });
    store.addUser({ id: "u2", name: "carol", tokenHash: hashToken("viewtok"), role: "viewer", createdAt: 2 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "required" });
    const patch = (body: string, tok?: string): Promise<Response> =>
      fetch(`${srv!.base}/api/config`, { method: "PATCH", headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body });
    const get = async (): Promise<ServerConfigDto> => (await config(srv!.base, "admintok")) as unknown as ServerConfigDto;

    // Boot default: dark, not enforced, sourced from env.
    const boot = await get();
    expect(boot.ui).toMatchObject({ defaultTheme: "dark", enforceTheme: false });
    expect(boot.sources).toMatchObject({ theme: "env", enforceTheme: "env" });

    // Viewers can't change it.
    expect((await patch(JSON.stringify({ ui: { defaultTheme: "light" } }), "viewtok")).status).toBe(403);

    // Admin sets light + enforces; the PATCH response and a later GET both reflect it.
    const res = await patch(JSON.stringify({ ui: { defaultTheme: "light", enforceTheme: true } }), "admintok");
    expect(res.status).toBe(200);
    expect(((await res.json()) as ServerConfigDto).ui).toMatchObject({ defaultTheme: "light", enforceTheme: true });
    const after = await get();
    expect(after.ui).toMatchObject({ defaultTheme: "light", enforceTheme: true });
    expect(after.sources).toMatchObject({ theme: "ui", enforceTheme: "ui" });

    // Lifting the lock leaves the default in place.
    await patch(JSON.stringify({ ui: { enforceTheme: false } }), "admintok");
    expect((await get()).ui).toMatchObject({ defaultTheme: "light", enforceTheme: false });
  });

  it("shows the port to any reader and the data dir to admins only", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("admintok"), role: "admin", createdAt: 1 });
    store.addUser({ id: "u2", name: "carol", tokenHash: hashToken("viewtok"), role: "viewer", createdAt: 2 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "required", port: 4317, dataDir: "/var/lib/flowwright" });

    const admin = (await config(srv.base, "admintok")) as unknown as ServerConfigDto;
    expect(admin.infra).toMatchObject({ port: 4317, portSource: "env", dataDir: "/var/lib/flowwright" });

    const viewer = (await config(srv.base, "viewtok")) as unknown as ServerConfigDto;
    expect(viewer.infra.port).toBe(4317);
    expect(viewer.infra).not.toHaveProperty("dataDir");
  });

  it("marks the port as file-sourced when set in the config file", async () => {
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "disabled", port: 9000, portFromFile: true });
    const body = (await config(srv.base)) as unknown as ServerConfigDto;
    expect(body.infra).toMatchObject({ port: 9000, portSource: "file" });
  });

  it("lets an admin disable and re-enable auth at runtime (settings:admin)", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("admintok"), role: "admin", createdAt: 1 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "required" });
    const patch = (body: string, tok?: string): Promise<Response> =>
      fetch(`${srv!.base}/api/config`, { method: "PATCH", headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body });

    // Enforced: an unauthenticated read is rejected.
    expect((await fetch(`${srv.base}/api/me`)).status).toBe(401);

    // Admin disables auth → the server is open on the very next request.
    const off = await patch(JSON.stringify({ authMode: "disabled" }), "admintok");
    expect(off.status).toBe(200);
    const offBody = (await off.json()) as ServerConfigDto;
    expect(offBody.auth).toMatchObject({ mode: "disabled", open: true });
    expect(offBody.sources?.authMode).toBe("ui");
    const meOpen = await (await fetch(`${srv.base}/api/me`)).json() as { open: boolean };
    expect(meOpen.open).toBe(true);

    // Open server = implicit admin, so re-enabling needs no token.
    const on = await patch(JSON.stringify({ authMode: "required" }));
    expect(on.status).toBe(200);
    expect((await fetch(`${srv.base}/api/me`)).status).toBe(401);
  });

  it("reports explicit disabled auth as open even when users exist", async () => {
    store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("tok"), role: "admin", createdAt: 1 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "disabled" });
    const body = await config(srv.base);
    expect(() => ServerConfigDtoSchema.parse(body)).not.toThrow();
    expect(body).toMatchObject({ auth: { mode: "disabled", configured: false, open: true, users: 1 } });
  });
});
