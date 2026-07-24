import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WORKSPACE_ID, openRunStore, type RunStore } from "@flowwright/runtime";
import { hashPassword, register } from "../src/session-auth.js";
import type { ServiceContext } from "../src/services/index.js";

let dir: string;
let store: RunStore;

// A completed bootstrap admin (forcePasswordChange=false), so first-run setup is
// finished and firstRunAdmin() is null — registration is allowed to proceed.
async function seedAdmin(): Promise<void> {
  await store.addUser({ id: "usr-admin", name: "admin", tokenHash: "th", passwordHash: hashPassword("a-good-password-12"), forcePasswordChange: false, role: "admin", createdAt: 500 });
}

function ctx(overrides: Partial<ServiceContext> = {}): ServiceContext {
  let n = 0;
  return { store, logsRoot: join(dir, "runs"), env: {}, genId: () => `r${++n}`, now: () => 1000, registrationMode: "open", authMode: "required", ...overrides };
}

const body = { username: "alice", email: "alice@example.test", password: "a-sufficiently-long-pw" };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-register-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("self-service registration", () => {
  it("is closed by default (no registrationMode override → forbidden)", async () => {
    await seedAdmin();
    // Build a context with no registrationMode at all — the effective mode must
    // fall back to the hard `closed` default.
    const { registrationMode: _omit, ...noMode } = ctx();
    const r = await register(noMode as ServiceContext, body);
    expect(r).toMatchObject({ ok: false, error: { kind: "forbidden", code: "auth.registrationClosed" } });
    expect(await store.getUserByName("alice")).toBeNull();
  });

  it("is rejected on an auth-disabled instance even when open", async () => {
    await seedAdmin();
    const r = await register(ctx({ authMode: "disabled" }), body);
    expect(r).toMatchObject({ ok: false, error: { code: "auth.registrationClosed" } });
    expect(await store.getUserByName("alice")).toBeNull();
  });

  it("is rejected until first-run setup completes", async () => {
    // A sole bootstrap admin (forcePasswordChange=true) means setup is incomplete.
    await store.addUser({ id: "usr-boot", name: "admin", tokenHash: "th", passwordHash: hashPassword("temp"), forcePasswordChange: true, role: "admin", createdAt: 500 });
    const r = await register(ctx(), body);
    expect(r).toMatchObject({ ok: false, error: { kind: "conflict", code: "auth.setupRequired" } });
  });

  it("creates a fixed human member, joins Default as workspace_member, and signs in", async () => {
    await seedAdmin();
    const r = await register(ctx(), body);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.kind).toBe("authenticated");
    expect(r.value.cookie).toContain("fw_session=");
    const user = await store.getUserByName("alice");
    expect(user).toMatchObject({ name: "alice", role: "member", kind: "human", forcePasswordChange: false, email: "alice@example.test" });
    expect((await store.getWorkspaceMember(DEFAULT_WORKSPACE_ID, user!.id))?.role).toBe("workspace_member");
  });

  it("ignores any attempt to choose a role/kind (strict schema → invalid)", async () => {
    await seedAdmin();
    const r = await register(ctx(), { ...body, role: "admin" } as unknown);
    expect(r).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(await store.getUserByName("alice")).toBeNull();
  });

  it("returns a generic conflict for a duplicate username (case-insensitive)", async () => {
    await seedAdmin();
    expect((await register(ctx(), body)).ok).toBe(true);
    const dup = await register(ctx(), { ...body, username: "ALICE", email: "other@example.test" });
    expect(dup).toMatchObject({ ok: false, error: { kind: "conflict", code: "auth.registrationUnavailable" } });
  });

  it("returns the same generic conflict for a duplicate email", async () => {
    await seedAdmin();
    expect((await register(ctx(), body)).ok).toBe(true);
    const dup = await register(ctx(), { ...body, username: "bob" });
    expect(dup).toMatchObject({ ok: false, error: { code: "auth.registrationUnavailable" } });
  });

  it("routes a required_all account to enrollment (no policy-bypass session)", async () => {
    await seedAdmin();
    const r = await register(ctx({ mfaPolicy: "required_all" }), body);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.kind).toBe("enrollment_required");
    expect(r.value.me).toMatchObject({ mfaEnrollmentRequired: true });
  });

  it("never returns a usable token or temporary password", async () => {
    await seedAdmin();
    const r = await register(ctx(), body);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(JSON.stringify(r.value)).not.toContain("temporaryPassword");
    expect("token" in (r.value as object)).toBe(false);
  });
});
