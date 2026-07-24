import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { completeSetup, hashPassword, verifySetupPassword } from "../src/session-auth.js";
import { firstRunAdmin, resolveMe, type AuthProvider } from "../src/auth.js";
import type { ServiceContext } from "../src/services/index.js";

let dir: string;
let store: RunStore;

const TEMP = "temp-password-123";

function ctx(): ServiceContext {
  let n = 0;
  return { store, logsRoot: join(dir, "runs"), env: {}, genId: () => `r${++n}`, now: () => 1000 };
}

// resolveMe only needs the provider to report "configured, but nobody authenticated".
const unauthProvider: AuthProvider = { configured: async () => true, authenticate: async () => null };
const req = {} as Parameters<typeof resolveMe>[0];

async function seedBootstrapAdmin(): Promise<void> {
  await store.addUser({
    id: "usr-boot",
    name: "admin",
    tokenHash: "th",
    passwordHash: hashPassword(TEMP),
    forcePasswordChange: true,
    role: "admin",
    createdAt: 500,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-setup-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("first-run setup", () => {
  it("firstRunAdmin: null with no users, the admin once bootstrapped, null once a second user exists", async () => {
    expect(await firstRunAdmin(store)).toBeNull();
    await seedBootstrapAdmin();
    expect((await firstRunAdmin(store))?.id).toBe("usr-boot");
    await store.addUser({ id: "usr-2", name: "bob", tokenHash: "t2", passwordHash: hashPassword("x"), forcePasswordChange: false, role: "member", createdAt: 600 });
    expect(await firstRunAdmin(store)).toBeNull();
  });

  it("resolveMe reports setupRequired (200) on an untouched instance instead of 401", async () => {
    await seedBootstrapAdmin();
    const res = await resolveMe(req, unauthProvider, store);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ authenticated: false, open: false, setupRequired: true });
  });

  it("verifySetupPassword: ok for the right password, unauthorized for the wrong one, without mutating", async () => {
    await seedBootstrapAdmin();
    expect(await verifySetupPassword(ctx(), { tempPassword: TEMP })).toMatchObject({ ok: true, value: { ok: true } });
    expect(await verifySetupPassword(ctx(), { tempPassword: "wrong" })).toMatchObject({ ok: false, error: { kind: "unauthorized" } });
    expect(await verifySetupPassword(ctx(), {})).toMatchObject({ ok: false, error: { kind: "invalid" } });
    // still first-run: verify never mutates
    expect((await store.getUser("usr-boot"))?.forcePasswordChange).toBe(true);
  });

  it("verifySetupPassword: conflict once setup is complete", async () => {
    await seedBootstrapAdmin();
    await completeSetup(ctx(), { tempPassword: TEMP, username: "owner", password: "a-good-password-12" });
    expect(await verifySetupPassword(ctx(), { tempPassword: TEMP })).toMatchObject({ ok: false, error: { kind: "conflict" } });
  });

  it("rejects the wrong temporary password without mutating the admin", async () => {
    await seedBootstrapAdmin();
    const r = await completeSetup(ctx(), { tempPassword: "wrong", username: "owner", password: "a-good-password-12" });
    expect(r).toMatchObject({ ok: false, error: { kind: "unauthorized" } });
    expect((await store.getUser("usr-boot"))?.forcePasswordChange).toBe(true);
  });

  it("validates the request body (short password, blank username)", async () => {
    await seedBootstrapAdmin();
    expect(await completeSetup(ctx(), { tempPassword: TEMP, username: "owner", password: "short" })).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(await completeSetup(ctx(), { tempPassword: TEMP, username: "", password: "a-good-password-12" })).toMatchObject({ ok: false, error: { kind: "invalid" } });
  });

  it("claims the admin: sets username/email/password, clears forcePasswordChange, and signs in", async () => {
    await seedBootstrapAdmin();
    const r = await completeSetup(ctx(), { tempPassword: TEMP, username: "owner", email: "owner@example.com", password: "a-good-password-12" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.me).toMatchObject({ authenticated: true, name: "owner", email: "owner@example.com", forcePasswordChange: false });
    expect(r.value.cookie).toContain("fw_session=");

    const user = await store.getUser("usr-boot");
    expect(user).toMatchObject({ name: "owner", email: "owner@example.com", forcePasswordChange: false });

    // Setup is now complete: no longer first-run, so resolveMe falls back to 401.
    expect(await firstRunAdmin(store)).toBeNull();
    expect((await resolveMe(req, unauthProvider, store)).status).toBe(401);
  });

  it("is inert once setup has completed (second attempt conflicts)", async () => {
    await seedBootstrapAdmin();
    await completeSetup(ctx(), { tempPassword: TEMP, username: "owner", password: "a-good-password-12" });
    const again = await completeSetup(ctx(), { tempPassword: TEMP, username: "owner", password: "another-good-pw-12" });
    expect(again).toMatchObject({ ok: false, error: { kind: "conflict" } });
  });
});
