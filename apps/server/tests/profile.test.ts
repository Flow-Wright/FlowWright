/**
 * Self-service profile: a signed-in user edits their own name/email, generates a
 * personal API token, signs in by email, and deletes their own account — with the
 * last-admin guard and email uniqueness enforced.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { MeDtoSchema, UserTokenDtoSchema } from "@flowwright/api-contract";
import { hashPassword, hashToken } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

let work: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;
const ADMIN = "fw_admin";
const BOB = "fw_bob";
const BOB_PW = "bobs-long-password";

const auth = (t?: string): Record<string, string> => (t ? { authorization: `Bearer ${t}` } : {});
const req = (method: string, path: string, t?: string, body?: unknown): Promise<Response> =>
  body !== undefined
    ? fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...auth(t) }, body: JSON.stringify(body) })
    : fetch(`${base}${path}`, { method, headers: auth(t) });

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-profile-"));
  store = await openRunStore(join(work, "state.db"));
  store.addUser({ id: "u-admin", name: "alice", tokenHash: hashToken(ADMIN), role: "admin", createdAt: 1, passwordHash: hashPassword("alice-long-password") });
  store.addUser({ id: "u-bob", name: "bob", tokenHash: hashToken(BOB), role: "member", createdAt: 2, passwordHash: hashPassword(BOB_PW) });
  srv = await startTestServer({ store, logsRoot: join(work, "runs"), authMode: "required" });
  base = srv.base;
});
afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("self-service profile", () => {
  it("edits name + email, reflected in /api/me", async () => {
    const res = await req("PATCH", "/api/profile", BOB, { name: "bobby", email: "bob@example.io" });
    expect(res.status).toBe(200);
    const me = MeDtoSchema.parse(await res.json());
    expect(me).toMatchObject({ name: "bobby", email: "bob@example.io" });
    expect(MeDtoSchema.parse(await (await req("GET", "/api/me", BOB)).json())).toMatchObject({ name: "bobby", email: "bob@example.io" });
  });

  it("persists the preferred UI locale and allows following defaults again", async () => {
    const selected = MeDtoSchema.parse(await (await req("PATCH", "/api/profile", BOB, { locale: "es" })).json());
    expect(selected.locale).toBe("es");
    expect(MeDtoSchema.parse(await (await req("GET", "/api/me", BOB)).json()).locale).toBe("es");
    const automatic = MeDtoSchema.parse(await (await req("PATCH", "/api/profile", BOB, { locale: null })).json());
    expect(automatic.locale).toBeNull();
  });

  it("lets the user sign in with their email", async () => {
    await req("PATCH", "/api/profile", BOB, { email: "bob@example.io" });
    const ok = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "bob@example.io", password: BOB_PW }) });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { status: string; me: unknown };
    expect(body.status).toBe("authenticated");
    expect(MeDtoSchema.parse(body.me)).toMatchObject({ name: "bob", role: "member" });
  });

  it("rejects an email already in use", async () => {
    await req("PATCH", "/api/profile", BOB, { email: "shared@example.io" });
    const clash = await req("PATCH", "/api/profile", ADMIN, { email: "shared@example.io" });
    expect(clash.status).toBe(409);
  });

  it("generates a personal API token that authenticates (old one stops)", async () => {
    const rotated = UserTokenDtoSchema.parse(await (await req("POST", "/api/profile/token", BOB)).json());
    expect(rotated.token).toMatch(/^fw_/);
    expect(rotated.token).not.toBe(BOB);
    expect((await (await req("GET", "/api/me", rotated.token)).json() as { name: string }).name).toBe("bob");
    expect((await req("GET", "/api/me", BOB)).status).toBe(401); // old token revoked
  });

  it("deletes own account, but not the last admin", async () => {
    expect((await req("DELETE", "/api/profile", ADMIN)).status).toBe(409); // alice is the only admin
    expect((await req("DELETE", "/api/profile", BOB)).status).toBe(200);
    expect((await req("GET", "/api/me", BOB)).status).toBe(401); // bob is gone
  });
});
