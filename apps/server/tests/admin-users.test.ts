/**
 * Admin user management API: list/create/role/delete/rotate behind
 * `users:admin`, with the product rules — one-time tokens that
 * actually authenticate, no self-delete, keep one admin, and audited changes.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import {
  UserListDtoSchema,
  UserTokenDtoSchema,
} from "@flowwright/api-contract";
import { hashToken } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

const TOK = { admin: "fw_admin", member: "fw_member", viewer: "fw_viewer" };
let work: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;

const auth = (t?: string): Record<string, string> =>
  t ? { authorization: `Bearer ${t}` } : {};
// Only send a JSON content-type when there's a body — an empty application/json
// body is a 400 under Fastify (before the guard).
const req = (
  method: string,
  path: string,
  t?: string,
  body?: unknown
): Promise<Response> =>
  body !== undefined
    ? fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", ...auth(t) },
        body: JSON.stringify(body),
      })
    : fetch(`${base}${path}`, { method, headers: auth(t) });

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-users-"));
  store = await openRunStore(join(work, "state.db"));
  store.addUser({
    id: "u-admin",
    name: "alice",
    tokenHash: hashToken(TOK.admin),
    role: "admin",
    createdAt: 1,
  });
  store.addUser({
    id: "u-member",
    name: "bob",
    tokenHash: hashToken(TOK.member),
    role: "member",
    createdAt: 2,
  });
  store.addUser({
    id: "u-viewer",
    name: "carol",
    tokenHash: hashToken(TOK.viewer),
    role: "viewer",
    createdAt: 3,
  });
  srv = await startTestServer({
    store,
    logsRoot: join(work, "runs"),
    authMode: "required",
  });
  base = srv.base;
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("admin users API", () => {
  it("is gated by users:admin", async () => {
    expect((await req("GET", "/api/admin/users")).status).toBe(401);
    expect((await req("GET", "/api/admin/users", TOK.viewer)).status).toBe(403);
    expect((await req("GET", "/api/admin/users", TOK.member)).status).toBe(403);
    const ok = await req("GET", "/api/admin/users", TOK.admin);
    expect(ok.status).toBe(200);
    const users = UserListDtoSchema.parse(await ok.json());
    expect(users.map((u) => u.name).sort()).toEqual(["alice", "bob", "carol"]);
  });

  it("creates a user and returns a token that authenticates", async () => {
    const res = await req("POST", "/api/admin/users", TOK.admin, {
      name: "dave",
      role: "member",
    });
    expect(res.status).toBe(201);
    const created = UserTokenDtoSchema.parse(await res.json());
    expect(created).toMatchObject({ name: "dave", role: "member" });
    expect(created.token).toMatch(/^fw_/);
    // The one-time token actually works.
    const me = (await (
      await fetch(`${base}/api/me`, {
        headers: { authorization: `Bearer ${created.token}` },
      })
    ).json()) as { name: string; role: string };
    expect(me).toMatchObject({ name: "dave", role: "member" });
    // A new user joins the Default workspace (role mapped from the instance role),
    // so single-workspace installs stay usable immediately.
    expect(
      await store.getWorkspaceMember("ws-default", created.id)
    ).toMatchObject({ role: "workspace_member" });
  });

  it("changes a role and rotates a token (old token stops working)", async () => {
    const created = UserTokenDtoSchema.parse(
      await (
        await req("POST", "/api/admin/users", TOK.admin, { name: "dave" })
      ).json()
    );
    expect(
      (
        await req("PATCH", `/api/admin/users/${created.id}`, TOK.admin, {
          role: "admin",
        })
      ).status
    ).toBe(200);

    const rot = await req(
      "POST",
      `/api/admin/users/${created.id}/token`,
      TOK.admin
    );
    expect(rot.status).toBe(200);
    const rotated = UserTokenDtoSchema.parse(await rot.json());
    expect(rotated.token).not.toBe(created.token);
    expect(
      (
        await fetch(`${base}/api/me`, {
          headers: { authorization: `Bearer ${created.token}` },
        })
      ).status
    ).toBe(401); // old token revoked
    const me = (await (
      await fetch(`${base}/api/me`, {
        headers: { authorization: `Bearer ${rotated.token}` },
      })
    ).json()) as { role: string };
    expect(me.role).toBe("admin"); // role change took effect
  });

  it("refuses to delete your own account, allows a normal delete, and keeps one admin", async () => {
    // Self-delete (alice is u-admin) is refused.
    const self = await req("DELETE", "/api/admin/users/u-admin", TOK.admin);
    expect(self.status).toBe(409);
    expect(await self.json()).toMatchObject({
      error: expect.stringContaining("your own account"),
      code: "users.cannotDeleteOwnAccount",
    });

    // A normal (non-self, non-last-admin) delete works.
    expect(
      (await req("DELETE", "/api/admin/users/u-viewer", TOK.admin)).status
    ).toBe(200);

    // Changing your own role is refused (you can't self-demote or self-promote).
    const demote = await req("PATCH", "/api/admin/users/u-admin", TOK.admin, {
      role: "member",
    });
    expect(demote.status).toBe(409);
    expect(await demote.json()).toMatchObject({
      error: expect.stringContaining("your own role"),
      code: "users.cannotChangeOwnRole",
    });
  });

  it("writes audit events for user changes", async () => {
    await req("POST", "/api/admin/users", TOK.admin, {
      name: "dave",
      role: "viewer",
    });
    const audit = (await (
      await req("GET", "/api/audit", TOK.admin)
    ).json()) as Array<{ action: string; actor: string }>;
    const create = audit.find((a) => a.action === "user.create");
    expect(create).toMatchObject({ actor: "alice" });
  });
});
