import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { openRunStore, DEFAULT_WORKSPACE_ID, type ProjectRow, type RunStore } from "@flowwright/runtime";
import { authenticate, authorize, createTokenAuthProvider, hasRole, hashToken, normalizeRole, permissionsFor } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

let work: string;
let store: RunStore;
let srv: TestServer | undefined;

const TOK = { admin: "fw_admin_tok", member: "fw_member_tok", viewer: "fw_viewer_tok" };

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-auth-"));
  store = await openRunStore(join(work, "state.db"));
  store.addUser({ id: "u-admin", name: "alice", tokenHash: hashToken(TOK.admin), role: "admin", createdAt: 1 });
  store.addUser({ id: "u-member", name: "bob", tokenHash: hashToken(TOK.member), role: "member", createdAt: 2 });
  store.addUser({ id: "u-viewer", name: "carol", tokenHash: hashToken(TOK.viewer), role: "viewer", createdAt: 3 });
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

function req(token?: string): IncomingMessage {
  return { headers: token ? { authorization: `Bearer ${token}` } : {} } as IncomingMessage;
}

function workspaceProject(id: string): ProjectRow {
  return {
    id,
    workspaceId: DEFAULT_WORKSPACE_ID,
    slug: id,
    name: id,
    repo: "https://github.com/a/b.git",
    branch: null,
    file: "pipeline.ts",
    setup: null,
    schedule: null,
    archived: false,
    createdAt: 1,
    requiredLabels: [],
    requiredCapabilities: [],
    priority: 0,
    maxConcurrency: null,
    preferredLabels: [],
  };
}

describe("auth unit", () => {
  it("resolves user tokens to their role and rejects unknown tokens", async () => {
    expect((await authenticate(req(TOK.admin), { store }))?.role).toBe("admin");
    expect((await authenticate(req(TOK.member), { store }))?.name).toBe("bob");
    expect(await authenticate(req("nope"), { store })).toBeNull();
    expect(await authenticate(req(), { store })).toBeNull();
  });

  it("supports disabled and required auth modes explicitly", async () => {
    expect((await authenticate(req(TOK.admin), { store, mode: "disabled" }))?.role).toBe("admin");
    expect(await createTokenAuthProvider({ store, mode: "disabled" }).configured()).toBe(false);
    expect(await createTokenAuthProvider({ store, mode: "required" }).configured()).toBe(true);

    const empty = await openRunStore(join(work, "empty.db"));
    try {
      expect(await createTokenAuthProvider({ store: empty, mode: "required" }).configured()).toBe(true);
      expect(await authenticate(req(), { store: empty, mode: "required" })).toBeNull();
    } finally {
      empty.close();
    }
  });

  it("enforces the role hierarchy admin > member > viewer", () => {
    const admin = { id: "a", name: "a", role: "admin" as const };
    const viewer = { id: "v", name: "v", role: "viewer" as const };
    expect(hasRole(admin, "member")).toBe(true);
    expect(hasRole(viewer, "member")).toBe(false);
    expect(hasRole(viewer, "viewer")).toBe(true);
    expect(normalizeRole("root")).toBe("viewer");
  });

  it("authorizes by permission, with roles as supersets", () => {
    const admin = { id: "a", name: "a", role: "admin" as const };
    const member = { id: "m", name: "m", role: "member" as const };
    const viewer = { id: "v", name: "v", role: "viewer" as const };
    // viewer: reads only
    expect(authorize(viewer, "run:read")).toBe(true);
    expect(authorize(viewer, "run:trigger")).toBe(false);
    // member: reads + run lifecycle, but no admin capabilities
    expect(authorize(member, "run:trigger")).toBe(true);
    expect(authorize(member, "run:cancel")).toBe(true);
    expect(authorize(member, "project:create")).toBe(false);
    expect(authorize(member, "secret:write")).toBe(false);
    // admin: everything, and a strict superset of member's set
    expect(authorize(admin, "users:admin")).toBe(true);
    expect(permissionsFor(member).every((p) => permissionsFor(admin).includes(p))).toBe(true);
    expect(permissionsFor(viewer).every((p) => permissionsFor(member).includes(p))).toBe(true);
  });
});

describe("run server RBAC", () => {
  async function start(): Promise<string> {
    srv = await startTestServer({ store, logsRoot: join(work, "runs"), authMode: "required" });
    return srv.base;
  }
  const bearer = (t?: string) => (t ? { authorization: `Bearer ${t}`, "content-type": "application/json" } : { "content-type": "application/json" });

  // A project is created/run inside a workspace. Instance member/viewer
  // become Default-workspace members so these tests exercise the workspace
  // capability layer, not the coarse instance role gate.
  async function joinDefault(): Promise<void> {
    await store.setWorkspaceMember({ workspaceId: DEFAULT_WORKSPACE_ID, userId: "u-member", role: "workspace_member", createdAt: 1 });
    await store.setWorkspaceMember({ workspaceId: DEFAULT_WORKSPACE_ID, userId: "u-viewer", role: "workspace_viewer", createdAt: 1 });
  }

  it("create project requires workspace-admin capability", async () => {
    const base = await start();
    await joinDefault();
    const body = JSON.stringify({ name: "x", repo: "https://github.com/a/b.git" });
    expect((await fetch(`${base}/api/projects`, { method: "POST", headers: bearer(), body })).status).toBe(401);
    // members/viewers belong to the workspace but cannot create projects → 403.
    expect((await fetch(`${base}/api/projects`, { method: "POST", headers: bearer(TOK.viewer), body })).status).toBe(403);
    expect((await fetch(`${base}/api/projects`, { method: "POST", headers: bearer(TOK.member), body })).status).toBe(403);
    expect((await fetch(`${base}/api/projects`, { method: "POST", headers: bearer(TOK.admin), body })).status).toBe(201);
  });

  it("running a project is gated by workspace capability; unknown projects are 404", async () => {
    const base = await start();
    await joinDefault();
    await store.addProject(workspaceProject("proj-run"));
    const hit = (id: string, t?: string) => fetch(`${base}/api/projects/${id}/run`, { method: "POST", ...(t ? { headers: { authorization: `Bearer ${t}` } } : {}) }).then((r) => r.status);
    expect(await hit("proj-run")).toBe(401);
    // viewer may read the workspace but not trigger → 403, decided before the run starts.
    expect(await hit("proj-run", TOK.viewer)).toBe(403);
    // an inaccessible/unknown project is indistinguishable from not-found → 404.
    expect(await hit("missing", TOK.member)).toBe(404);
    expect(await hit("missing", TOK.admin)).toBe(404);
  });

  it("reads require authentication on a configured server; /api/me reports the caller", async () => {
    const base = await start();
    // A configured server does not serve reads to anonymous clients, but any
    // authenticated reader (viewer) may read.
    expect((await fetch(`${base}/api/projects`)).status).toBe(401);
    expect((await fetch(`${base}/api/projects`, { headers: bearer(TOK.viewer) })).status).toBe(200);
    const me = (await (await fetch(`${base}/api/me`, { headers: bearer(TOK.member) })).json()) as { role: string; name: string; permissions: string[] };
    expect(me).toMatchObject({ role: "member", name: "bob" });
    // the resolved capability set travels on /api/me so clients drive UI from it
    expect(me.permissions).toEqual(expect.arrayContaining(["run:read", "run:trigger", "run:cancel", "run:retry"]));
    expect(me.permissions).not.toContain("project:create");
    expect((await fetch(`${base}/api/me`, { headers: bearer("bad") })).status).toBe(401);
  });

  it("an open server reports the full admin permission set on /api/me", async () => {
    // Explicit FW_AUTH=disabled → open mode → caller acts as implicit admin.
    const openStore = await openRunStore(join(work, "open.db"));
    const open = await startTestServer({ store: openStore, logsRoot: join(work, "open-runs"), authMode: "disabled" });
    try {
      const base = open.base;
      const me = (await (await fetch(`${base}/api/me`)).json()) as { open: boolean; role: string; permissions: string[] };
      expect(me).toMatchObject({ open: true, role: "admin" });
      expect(me.permissions).toContain("users:admin");
    } finally {
      await open.close();
      openStore.close();
    }
  });
});
