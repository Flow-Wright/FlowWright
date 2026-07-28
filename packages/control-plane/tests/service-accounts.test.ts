import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { authorize, permissionsFor, toPrincipal, type Principal } from "../src/auth.js";
import * as svc from "../src/services/index.js";
import * as ws from "../src/workspaces.js";
import { authorizeWorkspaceAction, getWorkspaceAccess, userActor } from "../src/workspace-access.js";
import { createServiceAccount } from "../src/users.js";

let dir: string;
let store: RunStore;
let seq = 0;
function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 1000, genId: () => `r${++seq}`, actor: "tester" };
}
const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };

async function principalOf(id: string): Promise<Principal> {
  const user = await store.getUser(id);
  if (user === null) throw new Error("user vanished");
  return toPrincipal(user);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-sa-"));
  store = await openRunStore(join(dir, "state.db"));
  await store.addUser({ id: admin.id, name: admin.name, tokenHash: "th-admin", role: "admin", createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("workspace-scoped service accounts", () => {
  it("confines a scoped account to its one workspace and strips global permissions", async () => {
    const a = await ws.createWorkspace(ctx(), admin, { slug: "a", name: "A" });
    const b = await ws.createWorkspace(ctx(), admin, { slug: "b", name: "B" });
    if (!a.ok || !b.ok) throw new Error("setup failed");

    const created = await createServiceAccount(ctx(), { name: "ci-bot", workspaceScope: a.value.id, workspaceRole: "workspace_member" });
    if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);

    const p = await principalOf(created.value.id);
    expect(p.workspaceScope).toBe(a.value.id);
    // Hard isolation: effective global permissions collapse to workspace:read only.
    expect(permissionsFor(p)).toEqual(["workspace:read"]);
    expect(authorize(p, "workspace:read")).toBe(true);
    expect(authorize(p, "users:admin")).toBe(false);
    expect(authorize(p, "run:trigger")).toBe(false);

    // Membership lets it act in its workspace…
    const inA = await authorizeWorkspaceAction(ctx(), userActor(p), a.value.id, "triggerRun");
    expect(inA.ok).toBe(true);
    // …but the other workspace is invisible (existence-hiding 404), even the admin bypass never applies.
    const inB = await getWorkspaceAccess(ctx(), userActor(p), b.value.id);
    expect(inB.ok).toBe(false);
    if (!inB.ok) expect(inB.error.kind).toBe("not_found");
  });

  it("keeps a scoped account out of another workspace even when granted membership there", async () => {
    const a = await ws.createWorkspace(ctx(), admin, { slug: "a", name: "A" });
    const b = await ws.createWorkspace(ctx(), admin, { slug: "b", name: "B" });
    if (!a.ok || !b.ok) throw new Error("setup failed");
    const created = await createServiceAccount(ctx(), { name: "ci-bot", workspaceScope: a.value.id, workspaceRole: "workspace_member" });
    if (!created.ok) throw new Error("create failed");
    const p = await principalOf(created.value.id);

    // The grant `addWorkspaceMember` now refuses, written straight to the store so
    // the read paths are tested even against a row that predates that guard.
    await store.setWorkspaceMember({ workspaceId: b.value.id, userId: p.id, role: "workspace_member", createdAt: 2 });

    // Scope wins over membership on every read, not just the ones that happen to
    // route through workspace-access.ts.
    const reads = {
      getWorkspace: await ws.getWorkspace(ctx(), p, b.value.id),
      listWorkspaceMembers: await ws.listWorkspaceMembers(ctx(), p, b.value.id),
      listWorkspaceAudit: await ws.listWorkspaceAudit(ctx(), p, b.value.id),
      getWorkspaceUsage: await ws.getWorkspaceUsage(ctx(), p, b.value.id),
      workspaceMetricsSummary: await ws.workspaceMetricsSummary(ctx(), p, b.value.id),
    };
    for (const [name, result] of Object.entries(reads)) {
      expect(result.ok, `${name} leaked workspace B`).toBe(false);
      if (!result.ok) expect(result.error.kind, name).toBe("not_found");
    }

    // …and B never appears in the account's own workspace list.
    const visible = await ws.listWorkspaces(ctx(), p);
    expect(visible.map((w) => w.id)).toEqual([a.value.id]);

    // Its own workspace still works.
    const inA = await ws.getWorkspace(ctx(), p, a.value.id);
    expect(inA.ok).toBe(true);
  });

  it("refuses to add a scoped account as a member of another workspace", async () => {
    const a = await ws.createWorkspace(ctx(), admin, { slug: "a", name: "A" });
    const b = await ws.createWorkspace(ctx(), admin, { slug: "b", name: "B" });
    if (!a.ok || !b.ok) throw new Error("setup failed");
    const created = await createServiceAccount(ctx(), { name: "ci-bot", workspaceScope: a.value.id, workspaceRole: "workspace_member" });
    if (!created.ok) throw new Error("create failed");

    const added = await ws.addWorkspaceMember(ctx(), admin, b.value.id, { userId: created.value.id, role: "workspace_member" });
    expect(added.ok).toBe(false);
    if (!added.ok) expect(added.error.kind).toBe("invalid");

    // The account's own workspace is still a legal target.
    const readd = await ws.addWorkspaceMember(ctx(), admin, a.value.id, { userId: created.value.id, role: "workspace_viewer" });
    expect(readd.ok).toBe(true);
  });

  it("refuses to make a scoped account a global admin", async () => {
    const a = await ws.createWorkspace(ctx(), admin, { slug: "a", name: "A" });
    if (!a.ok) throw new Error("setup failed");
    const bad = await createServiceAccount(ctx(), { name: "bad", role: "admin", workspaceScope: a.value.id });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.kind).toBe("invalid");
  });

  it("a global service account keeps its role-based permissions", async () => {
    const created = await createServiceAccount(ctx(), { name: "global-bot", role: "member" });
    if (!created.ok) throw new Error("create failed");
    const p = await principalOf(created.value.id);
    expect(p.workspaceScope ?? null).toBeNull();
    expect(authorize(p, "run:trigger")).toBe(true);
  });

  it("lets a workspace admin manage scoped accounts, but not a viewer", async () => {
    const a = await ws.createWorkspace(ctx(), admin, { slug: "a", name: "A" });
    if (!a.ok) throw new Error("setup failed");
    // A workspace admin (non-instance-admin) mints a scoped account in their workspace.
    await store.addUser({ id: "u-wa", name: "wa", tokenHash: "th-wa", role: "member", createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
    await store.setWorkspaceMember({ workspaceId: a.value.id, userId: "u-wa", role: "workspace_admin", createdAt: 1 });
    const wsAdmin = await principalOf("u-wa");

    const made = await ws.createWorkspaceServiceAccount(ctx(), wsAdmin, a.value.id, { name: "team-bot", workspaceRole: "workspace_member" });
    expect(made.ok).toBe(true);
    if (!made.ok) throw new Error("mint failed");
    // The minted account is confined to this workspace.
    const p = await principalOf(made.value.id);
    expect(p.workspaceScope).toBe(a.value.id);

    const list = await ws.listWorkspaceServiceAccounts(ctx(), wsAdmin, a.value.id);
    expect(list.ok).toBe(true);
    if (list.ok) expect(list.value.map((u) => u.id)).toContain(made.value.id);

    // A workspace viewer cannot mint or list.
    await store.addUser({ id: "u-wv", name: "wv", tokenHash: "th-wv", role: "viewer", createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
    await store.setWorkspaceMember({ workspaceId: a.value.id, userId: "u-wv", role: "workspace_viewer", createdAt: 1 });
    const wsViewer = await principalOf("u-wv");
    const denied = await ws.createWorkspaceServiceAccount(ctx(), wsViewer, a.value.id, { name: "nope" });
    expect(denied.ok).toBe(false);
  });
});
