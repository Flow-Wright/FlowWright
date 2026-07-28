import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import type { Principal } from "../src/auth.js";
import * as svc from "../src/services/index.js";
import * as ws from "../src/workspaces.js";
import { isWorkspaceArtifactQuotaExceeded } from "../src/projects.js";
import {
  authorizeCredentialAction,
  authorizeProjectAction,
  authorizeRunAction,
  authorizeWorkspaceAction,
  getWorkspaceAccess,
  systemActor,
  userActor,
} from "../src/workspace-access.js";
import {
  listWorkspaceRuns,
  searchWorkspaceRuns,
} from "../src/workspace-runs.js";

let dir: string;
let store: RunStore;

let seq = 0;
function ctx(actor = "tester"): svc.ServiceContext {
  return {
    store,
    logsRoot: join(dir, "runs"),
    env: {},
    now: () => 1000,
    genId: () => `r${++seq}`,
    actor,
  };
}
const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };
const alice: Principal = { id: "u-alice", name: "alice", role: "member" }; // global member, not instance admin
const bob: Principal = { id: "u-bob", name: "bob", role: "viewer" };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-ws-"));
  store = await openRunStore(join(dir, "state.db"));
  for (const u of [admin, alice, bob]) {
    await store.addUser({
      id: u.id,
      name: u.name,
      tokenHash: `th-${u.id}`,
      role: u.role,
      createdAt: 0,
      email: null,
      passwordHash: null,
      forcePasswordChange: false,
    });
  }
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("workspace authorization", () => {
  it("enforces the workspace capability matrix, archived state, and resource invisibility", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "matrix-a",
      name: "Matrix A",
    });
    const b = await ws.createWorkspace(ctx(), admin, {
      slug: "matrix-b",
      name: "Matrix B",
    });
    if (!a.ok || !b.ok) throw new Error("setup failed");
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: bob.id,
      role: "workspace_viewer",
      createdAt: 1,
    });
    const projectA = await svc.createProject(ctx(), {
      name: "matrix-project-a",
      repo: "r",
      workspaceId: a.value.id,
    });
    const projectB = await svc.createProject(ctx(), {
      name: "matrix-project-b",
      repo: "r",
      workspaceId: b.value.id,
    });
    if (!projectA.ok || !projectB.ok) throw new Error("project setup failed");
    await store.enqueueRun({
      id: "matrix-run-a",
      pipeline: "p",
      projectId: projectA.value.id,
      queuedAt: 1,
    });
    await store.startRun({
      id: "matrix-unscoped",
      pipeline: "legacy",
      startedAt: 1,
    });

    expect(
      (await getWorkspaceAccess(ctx(), userActor(admin), a.value.id)).ok
    ).toBe(true);
    expect(
      (
        await authorizeWorkspaceAction(
          ctx(),
          userActor(alice),
          a.value.id,
          "triggerRun"
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await authorizeWorkspaceAction(
          ctx(),
          userActor(alice),
          a.value.id,
          "createProject"
        )
      ).ok
    ).toBe(false);
    const viewerMutation = await authorizeWorkspaceAction(
      ctx(),
      userActor(bob),
      a.value.id,
      "triggerRun"
    );
    expect(viewerMutation.ok).toBe(false);
    if (!viewerMutation.ok) expect(viewerMutation.error.kind).toBe("forbidden");
    expect(
      (
        await authorizeWorkspaceAction(
          ctx(),
          userActor(bob),
          a.value.id,
          "read"
        )
      ).ok
    ).toBe(true);

    const crossProject = await authorizeProjectAction(
      ctx(),
      userActor(alice),
      projectB.value.id,
      "read"
    );
    expect(crossProject.ok).toBe(false);
    if (!crossProject.ok) expect(crossProject.error.kind).toBe("not_found");
    const nestedMismatch = await authorizeProjectAction(
      ctx(),
      userActor(admin),
      projectA.value.id,
      "read",
      b.value.id
    );
    expect(nestedMismatch.ok).toBe(false);
    if (!nestedMismatch.ok) expect(nestedMismatch.error.kind).toBe("not_found");

    expect(
      (
        await authorizeRunAction(
          ctx(),
          userActor(alice),
          "matrix-run-a",
          "cancelRun"
        )
      ).ok
    ).toBe(true);
    const hiddenUnscoped = await authorizeRunAction(
      ctx(),
      userActor(alice),
      "matrix-unscoped",
      "read"
    );
    expect(hiddenUnscoped.ok).toBe(false);
    if (!hiddenUnscoped.ok) expect(hiddenUnscoped.error.kind).toBe("not_found");
    expect(
      (
        await authorizeRunAction(
          ctx(),
          userActor(admin),
          "matrix-unscoped",
          "read"
        )
      ).ok
    ).toBe(true);

    await store.createCredential({
      id: "matrix-credential-a",
      name: "A",
      type: "secretText",
      scopeKind: "workspace",
      scopeRef: a.value.id,
      provider: "builtin",
      valueEnc: "x",
      createdAt: 1,
    });
    await store.createCredential({
      id: "matrix-credential-b",
      name: "B",
      type: "secretText",
      scopeKind: "workspace",
      scopeRef: b.value.id,
      provider: "builtin",
      valueEnc: "x",
      createdAt: 1,
    });
    await store.createCredential({
      id: "matrix-credential-instance",
      name: "I",
      type: "secretText",
      scopeKind: "instance",
      scopeRef: null,
      provider: "builtin",
      valueEnc: "x",
      createdAt: 1,
    });
    expect(
      (
        await authorizeCredentialAction(
          ctx(),
          userActor(admin),
          "matrix-credential-instance"
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await authorizeCredentialAction(
          ctx(),
          userActor(alice),
          "matrix-credential-a"
        )
      ).ok
    ).toBe(false);
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_admin",
      createdAt: 1,
    });
    expect(
      (
        await authorizeCredentialAction(
          ctx(),
          userActor(alice),
          "matrix-credential-a"
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await authorizeCredentialAction(
          ctx(),
          userActor(alice),
          "matrix-credential-instance"
        )
      ).ok
    ).toBe(false);
    const hiddenCredential = await authorizeCredentialAction(
      ctx(),
      userActor(alice),
      "matrix-credential-b"
    );
    expect(hiddenCredential.ok).toBe(false);
    if (!hiddenCredential.ok)
      expect(hiddenCredential.error.kind).toBe("not_found");

    await store.setWorkspaceArchived(a.value.id, true);
    expect(
      (
        await authorizeWorkspaceAction(
          ctx(),
          userActor(alice),
          a.value.id,
          "read"
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await authorizeWorkspaceAction(
          ctx(),
          userActor(admin),
          a.value.id,
          "createProject"
        )
      ).ok
    ).toBe(false);
    expect(
      (
        await authorizeWorkspaceAction(
          ctx(),
          systemActor("config:reconcile"),
          a.value.id,
          "updateProject"
        )
      ).ok
    ).toBe(false);
    expect(
      (
        await authorizeWorkspaceAction(
          ctx(),
          userActor(admin),
          a.value.id,
          "archiveWorkspace"
        )
      ).ok
    ).toBe(true);
    expect(
      (await ws.updateWorkspace(ctx(), admin, a.value.id, { archived: false }))
        .ok
    ).toBe(true);
  });

  it("lists workspace-scoped runs for members, hides another workspace's runs, and paginates", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "runs-a",
      name: "Runs A",
    });
    const b = await ws.createWorkspace(ctx(), admin, {
      slug: "runs-b",
      name: "Runs B",
    });
    if (!a.ok || !b.ok) throw new Error("setup failed");
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });
    const pa = await svc.createProject(ctx(), {
      name: "pa",
      repo: "r",
      workspaceId: a.value.id,
    });
    const pb = await svc.createProject(ctx(), {
      name: "pb",
      repo: "r",
      workspaceId: b.value.id,
    });
    if (!pa.ok || !pb.ok) throw new Error("project setup failed");
    await store.enqueueRun({
      id: "run-a1",
      pipeline: "pa",
      projectId: pa.value.id,
      queuedAt: 10,
      triggeredBy: "alice",
    });
    await store.enqueueRun({
      id: "run-a2",
      pipeline: "pa",
      projectId: pa.value.id,
      queuedAt: 20,
      triggeredBy: "alice",
    });
    await store.enqueueRun({
      id: "run-b1",
      pipeline: "pb",
      projectId: pb.value.id,
      queuedAt: 30,
      triggeredBy: "bob",
    });

    const aliceA = await listWorkspaceRuns(ctx(), userActor(alice), a.value.id);
    expect(aliceA.ok && aliceA.value.items.map((r) => r.id)).toEqual([
      "run-a2",
      "run-a1",
    ]); // scoped, newest-first

    const aliceB = await listWorkspaceRuns(ctx(), userActor(alice), b.value.id); // not a member
    expect(aliceB.ok).toBe(false);
    if (!aliceB.ok) expect(aliceB.error.kind).toBe("not_found");

    const adminB = await listWorkspaceRuns(ctx(), userActor(admin), b.value.id);
    expect(adminB.ok && adminB.value.items.map((r) => r.id)).toEqual([
      "run-b1",
    ]);

    const page1 = await listWorkspaceRuns(ctx(), userActor(alice), a.value.id, {
      limit: 1,
    });
    expect(page1.ok && page1.value.items.map((r) => r.id)).toEqual(["run-a2"]);
    expect(page1.ok && page1.value.nextCursor !== null).toBe(true);

    // Scoped search: a member finds A's runs by pipeline; B's stay invisible.
    const search = await searchWorkspaceRuns(
      ctx(),
      userActor(alice),
      a.value.id,
      "pa"
    );
    expect(search.ok && search.value.runs.map((r) => r.id).sort()).toEqual([
      "run-a1",
      "run-a2",
    ]);
    const searchB = await searchWorkspaceRuns(
      ctx(),
      userActor(alice),
      b.value.id,
      "pb"
    ); // not a member
    expect(searchB.ok).toBe(false);
    if (!searchB.ok) expect(searchB.error.kind).toBe("not_found");
  });

  it("summarizes workspace run health (success rate), scoped and member-gated", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "metrics-a",
      name: "Metrics A",
    });
    if (!a.ok) throw new Error("setup failed");
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });
    const p = await svc.createProject(ctx(), {
      name: "mp",
      repo: "r",
      workspaceId: a.value.id,
    });
    if (!p.ok) throw new Error("project setup failed");
    await store.enqueueRun({
      id: "m1",
      pipeline: "mp",
      projectId: p.value.id,
      queuedAt: 1,
    });
    await store.finishRun("m1", {
      status: "success",
      exitCode: 0,
      finishedAt: 5,
      durationMs: 4,
    });
    await store.enqueueRun({
      id: "m2",
      pipeline: "mp",
      projectId: p.value.id,
      queuedAt: 2,
    });
    await store.finishRun("m2", {
      status: "failed",
      exitCode: 1,
      finishedAt: 8,
      durationMs: 6,
    });

    const m = await ws.workspaceMetricsSummary(ctx(), alice, a.value.id);
    expect(m.ok && m.value.total).toBe(2);
    expect(m.ok && m.value.successRate).toBe(50); // 1 success / (1 success + 1 failed)

    const denied = await ws.workspaceMetricsSummary(ctx(), bob, a.value.id); // not a member
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.kind).toBe("not_found");
  });

  it("instance admin creates a workspace and becomes its workspace_admin", async () => {
    const r = await ws.createWorkspace(ctx(), admin, {
      slug: "platform",
      name: "Platform",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const got = await ws.getWorkspace(ctx(), admin, r.value.id);
    expect(got.ok && got.value.role).toBe("instance_admin");
    // The creator is recorded as a workspace_admin member.
    expect((await store.getWorkspaceMember(r.value.id, admin.id))?.role).toBe(
      "workspace_admin"
    );
  });

  it("rejects a duplicate slug", async () => {
    await ws.createWorkspace(ctx(), admin, { slug: "dup", name: "A" });
    const r = await ws.createWorkspace(ctx(), admin, {
      slug: "dup",
      name: "B",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("conflict");
  });

  it("a non-admin workspace_admin administers their workspace but not another", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "team-a",
      name: "A",
    });
    const b = await ws.createWorkspace(ctx(), admin, {
      slug: "team-b",
      name: "B",
    });
    if (!a.ok || !b.ok) throw new Error("setup failed");
    // Make alice a workspace_admin of A only.
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_admin",
      createdAt: 1,
    });

    // Alice can rename A...
    expect(
      (await ws.updateWorkspace(ctx(), alice, a.value.id, { name: "Renamed" }))
        .ok
    ).toBe(true);
    //...add a member to A...
    const add = await ws.addWorkspaceMember(ctx(), alice, a.value.id, {
      userId: bob.id,
      role: "workspace_viewer",
    });
    expect(add.ok).toBe(true);

    //...but B is invisible to her (404, not 403 — don't leak existence).
    const denyRead = await ws.getWorkspace(ctx(), alice, b.value.id);
    expect(denyRead.ok).toBe(false);
    if (!denyRead.ok) expect(denyRead.error.kind).toBe("not_found");
    const denyWrite = await ws.updateWorkspace(ctx(), alice, b.value.id, {
      name: "hax",
    });
    expect(denyWrite.ok).toBe(false);
    if (!denyWrite.ok) expect(denyWrite.error.kind).toBe("not_found");
  });

  it("a workspace_member (non-admin) can read but not administer", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "team",
      name: "T",
    });
    if (!a.ok) throw new Error("setup");
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: bob.id,
      role: "workspace_member",
      createdAt: 1,
    });
    expect((await ws.getWorkspace(ctx(), bob, a.value.id)).ok).toBe(true);
    const deny = await ws.updateWorkspace(ctx(), bob, a.value.id, {
      name: "x",
    });
    expect(deny.ok).toBe(false);
    if (!deny.ok) expect(deny.error.kind).toBe("forbidden");
  });

  it("listWorkspaces is membership-scoped (admins see all)", async () => {
    const a = await ws.createWorkspace(ctx(), admin, { slug: "a", name: "A" });
    await ws.createWorkspace(ctx(), admin, { slug: "b", name: "B" });
    if (!a.ok) throw new Error("setup");
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });

    const adminList = await ws.listWorkspaces(ctx(), admin);
    expect(adminList.length).toBeGreaterThanOrEqual(3); // default + a + b
    expect(adminList.every((w) => w.role === "instance_admin")).toBe(true);

    const aliceList = await ws.listWorkspaces(ctx(), alice);
    expect(aliceList.map((w) => w.slug)).toEqual(["a"]);
    expect(aliceList[0]?.role).toBe("workspace_member");
  });

  it("scopes the project list + detail by workspace membership", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "scoped",
      name: "Scoped",
    });
    if (!a.ok) throw new Error("setup");
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });
    // Create one project in the scoped workspace, one in Default.
    const inA = await svc.createProject(ctx(), {
      name: "p-a",
      repo: "r",
      workspaceId: a.value.id,
    });
    await svc.createProject(ctx(), { name: "p-default", repo: "r" });
    if (!inA.ok) throw new Error("create failed");

    // Admin sees both; alice (member of `scoped` only) sees just p-a; bob sees none.
    expect((await svc.listProjects(ctx(), admin)).length).toBe(2);
    expect((await svc.listProjects(ctx(), alice)).map((p) => p.name)).toEqual([
      "p-a",
    ]);
    expect((await svc.listProjects(ctx(), bob)).length).toBe(0);

    // Detail is 404 for a non-member, even with the id.
    expect((await svc.getProjectDetail(ctx(), inA.value.id, bob)).ok).toBe(
      false
    );
    expect((await svc.getProjectDetail(ctx(), inA.value.id, alice)).ok).toBe(
      true
    );
    expect((await svc.getProjectDetail(ctx(), inA.value.id, admin)).ok).toBe(
      true
    );
  });

  it("workspace-scoped credentials resolve project > workspace > instance", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "creds",
      name: "Creds",
    });
    if (!a.ok) throw new Error("setup");
    const proj = await svc.createProject(ctx(), {
      name: "p",
      repo: "r",
      workspaceId: a.value.id,
    });
    if (!proj.ok) throw new Error("setup");
    const key = randomBytes(32);
    const cctx = (): svc.ServiceContext => ({ ...ctx(), secretKey: key });

    // Three scopes share the name TOKEN; only workspace+instance share WS_ONLY; instance alone has INST_ONLY.
    await svc.createCredential(cctx(), {
      name: "TOKEN",
      type: "secretText",
      scope: { kind: "instance" },
      value: "i",
    });
    await svc.createCredential(cctx(), {
      name: "TOKEN",
      type: "secretText",
      scope: { kind: "workspace", workspaceId: a.value.id },
      value: "w",
    });
    await svc.createCredential(cctx(), {
      name: "TOKEN",
      type: "secretText",
      scope: { kind: "project", projectId: proj.value.id },
      value: "p",
    });
    await svc.createCredential(cctx(), {
      name: "WS_ONLY",
      type: "secretText",
      scope: { kind: "instance" },
      value: "i",
    });
    await svc.createCredential(cctx(), {
      name: "WS_ONLY",
      type: "secretText",
      scope: { kind: "workspace", workspaceId: a.value.id },
      value: "w",
    });
    await svc.createCredential(cctx(), {
      name: "INST_ONLY",
      type: "secretText",
      scope: { kind: "instance" },
      value: "i",
    });

    // Mirror the runtime resolver's precedence chain.
    const resolve = async (name: string): Promise<string | undefined> =>
      (
        (await store.getCredentialByName("project", proj.value.id, name)) ??
        (await store.getCredentialByName("workspace", a.value.id, name)) ??
        (await store.getCredentialByName("instance", null, name))
      )?.scopeKind;

    expect(await resolve("TOKEN")).toBe("project");
    expect(await resolve("WS_ONLY")).toBe("workspace");
    expect(await resolve("INST_ONLY")).toBe("instance");
  });

  it("rejects a workspace-scoped credential for a nonexistent workspace", async () => {
    const r = await svc.createCredential(
      { ...ctx(), secretKey: randomBytes(32) },
      {
        name: "X",
        type: "secretText",
        scope: { kind: "workspace", workspaceId: "ws-nope" },
        value: "v",
      }
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("not_found");
  });

  it("enforces a workspace's allowed-label routing ceiling on projects", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "routed",
      name: "Routed",
    });
    if (!a.ok) throw new Error("setup");
    await ws.updateWorkspace(ctx(), admin, a.value.id, {
      allowedLabels: ["linux", "gpu"],
    });

    // A project requiring an allowed label is fine.
    const okProj = await svc.createProject(ctx(), {
      name: "ok",
      repo: "r",
      workspaceId: a.value.id,
      worker: { requiredLabels: ["gpu"] },
    });
    expect(okProj.ok).toBe(true);

    // A project requiring a label outside the ceiling is rejected.
    const bad = await svc.createProject(ctx(), {
      name: "bad",
      repo: "r",
      workspaceId: a.value.id,
      worker: { requiredLabels: ["windows"] },
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.kind).toBe("forbidden");
      expect(bad.error.message).toContain("windows");
    }

    // updateProject is held to the same ceiling.
    if (okProj.ok) {
      const upd = await svc.updateProject(ctx(), okProj.value.id, {
        name: "ok",
        repo: "r",
        worker: { requiredLabels: ["arm64"] },
      });
      expect(upd.ok).toBe(false);
    }

    // A workspace with no ceiling (Default) allows any label.
    expect(
      (
        await svc.createProject(ctx(), {
          name: "free",
          repo: "r",
          worker: { requiredLabels: ["anything"] },
        })
      ).ok
    ).toBe(true);
  });

  it("flags a workspace over its artifact storage quota", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "quota",
      name: "Quota",
    });
    if (!a.ok) throw new Error("setup");
    const proj = await svc.createProject(ctx(), {
      name: "p",
      repo: "r",
      workspaceId: a.value.id,
    });
    if (!proj.ok) throw new Error("setup");
    await store.enqueueRun({
      id: "q1",
      pipeline: "p",
      projectId: proj.value.id,
      queuedAt: 1,
    });
    await store.addArtifact({
      runId: "q1",
      stageId: "build",
      name: "big.tar",
      sizeBytes: 150,
      sha256: "x",
      createdAt: 1,
    });

    // No quota → never exceeded.
    expect(await isWorkspaceArtifactQuotaExceeded(store, a.value.id)).toBe(
      false
    );
    // Quota below usage → exceeded.
    await ws.updateWorkspace(ctx(), admin, a.value.id, {
      artifactQuotaBytes: 100,
    });
    expect(await isWorkspaceArtifactQuotaExceeded(store, a.value.id)).toBe(
      true
    );
    // Quota above usage → not exceeded.
    await ws.updateWorkspace(ctx(), admin, a.value.id, {
      artifactQuotaBytes: 1000,
    });
    expect(await isWorkspaceArtifactQuotaExceeded(store, a.value.id)).toBe(
      false
    );
    // The quota is reflected on the workspace DTO.
    const detail = await ws.getWorkspace(ctx(), admin, a.value.id);
    expect(detail.ok && detail.value.artifactQuotaBytes).toBe(1000);
  });

  it("rejects creating a project in a workspace that does not exist", async () => {
    const r = await svc.createProject(ctx(), {
      name: "x",
      repo: "r",
      workspaceId: "ws-nope",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("invalid");
  });

  it("lets a workspace_admin manage their workspace's credentials without instance-admin", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "wa",
      name: "WA",
    });
    const b = await ws.createWorkspace(ctx(), admin, {
      slug: "wb",
      name: "WB",
    });
    if (!a.ok || !b.ok) throw new Error("setup");
    // alice is a global *member* (no credential:write) but workspace_admin of A; bob is a member of A.
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_admin",
      createdAt: 1,
    });
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: bob.id,
      role: "workspace_member",
      createdAt: 1,
    });
    const key = randomBytes(32);
    const cctx = (actor = "alice"): svc.ServiceContext => ({
      ...ctx(actor),
      secretKey: key,
    });

    // Alice creates + lists a workspace credential in A.
    const created = await ws.createWorkspaceCredential(
      cctx(),
      alice,
      a.value.id,
      { name: "NPM", type: "secretText", value: "tok" }
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.scopeKind).toBe("workspace");
    expect(created.value.scopeRef).toBe(a.value.id);
    const list = await ws.listWorkspaceCredentials(cctx(), alice, a.value.id);
    expect(list.ok && list.value.map((c) => c.name)).toEqual(["NPM"]);

    // A member can operate runs, but credential metadata remains admin-only.
    expect(
      (await ws.listWorkspaceCredentials(cctx("bob"), bob, a.value.id)).ok
    ).toBe(false);
    const memberCreate = await ws.createWorkspaceCredential(
      cctx("bob"),
      bob,
      a.value.id,
      { name: "X", type: "secretText", value: "v" }
    );
    expect(memberCreate.ok).toBe(false);
    if (!memberCreate.ok) expect(memberCreate.error.kind).toBe("forbidden");

    // Alice cannot touch workspace B (not a member) — invisible.
    const otherWs = await ws.createWorkspaceCredential(
      cctx(),
      alice,
      b.value.id,
      { name: "Y", type: "secretText", value: "v" }
    );
    expect(otherWs.ok).toBe(false);
    if (!otherWs.ok) expect(otherWs.error.kind).toBe("not_found");

    // Delete is scoped: alice removes A's credential; a non-A credential is not found.
    expect(
      (
        await ws.deleteWorkspaceCredential(
          cctx(),
          alice,
          a.value.id,
          created.value.id
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await ws.deleteWorkspaceCredential(
          cctx(),
          alice,
          a.value.id,
          "cred-nope"
        )
      ).ok
    ).toBe(false);
  });

  it("exposes a workspace's audit trail to its members", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "aud",
      name: "Aud",
    });
    if (!a.ok) throw new Error("setup");
    await ws.updateWorkspace(ctx(), admin, a.value.id, { name: "Renamed" });
    const trail = await ws.listWorkspaceAudit(ctx(), admin, a.value.id);
    expect(trail.ok).toBe(true);
    if (!trail.ok) return;
    const actions = trail.value.map((e) => e.action);
    expect(actions).toContain("workspace.create");
    expect(actions).toContain("workspace.update");
    expect(trail.value.every((e) => e.workspaceId === a.value.id)).toBe(true);
    // A non-member can't read it.
    expect((await ws.listWorkspaceAudit(ctx(), bob, a.value.id)).ok).toBe(
      false
    );
  });

  it("pages a workspace's audit trail backwards by seq", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "page",
      name: "Page",
    });
    if (!a.ok) throw new Error("setup");
    await ws.updateWorkspace(ctx(), admin, a.value.id, { name: "One" });
    await ws.updateWorkspace(ctx(), admin, a.value.id, { name: "Two" });

    const first = await ws.listWorkspaceAudit(ctx(), admin, a.value.id, {
      limit: 1,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value).toHaveLength(1);

    const next = await ws.listWorkspaceAudit(ctx(), admin, a.value.id, {
      limit: 1,
      before: first.value[0]!.seq,
    });
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.value).toHaveLength(1);
    // Strictly older, and still confined to this workspace.
    expect(next.value[0]!.seq).toBeLessThan(first.value[0]!.seq);
    expect(next.value[0]!.workspaceId).toBe(a.value.id);
  });

  it("summarizes workspace usage: run counts by status + artifact bytes", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "use",
      name: "Use",
    });
    if (!a.ok) throw new Error("setup");
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });
    const proj = await svc.createProject(ctx(), {
      name: "p",
      repo: "r",
      workspaceId: a.value.id,
    });
    if (!proj.ok) throw new Error("setup");
    await store.enqueueRun({
      id: "u1",
      pipeline: "p",
      projectId: proj.value.id,
      queuedAt: 1,
    });
    await store.enqueueRun({
      id: "u2",
      pipeline: "p",
      projectId: proj.value.id,
      queuedAt: 2,
    });
    await store.startRun({
      id: "u2",
      pipeline: "p",
      startedAt: 3,
      projectId: proj.value.id,
    });
    await store.addArtifact({
      runId: "u1",
      stageId: "build",
      name: "out.tar",
      sizeBytes: 100,
      sha256: "x",
      createdAt: 1,
    });
    await store.addArtifact({
      runId: "u2",
      stageId: "build",
      name: "out.tar",
      sizeBytes: 250,
      sha256: "y",
      createdAt: 1,
    });

    const usage = await ws.getWorkspaceUsage(ctx(), admin, a.value.id);
    expect(usage.ok).toBe(true);
    if (!usage.ok) return;
    expect(usage.value.runsTotal).toBe(2);
    expect(usage.value.runsByStatus.queued).toBe(1);
    expect(usage.value.runsByStatus.running).toBe(1);
    expect(usage.value.artifactBytes).toBe(350);
    // A member can read usage; a non-member cannot.
    expect((await ws.getWorkspaceUsage(ctx(), alice, a.value.id)).ok).toBe(
      true
    );
    expect((await ws.getWorkspaceUsage(ctx(), bob, a.value.id)).ok).toBe(false);
  });

  it("protects the last workspace admin from demotion/removal", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "solo",
      name: "Solo",
    });
    if (!a.ok) throw new Error("setup");
    // admin is the only workspace_admin (added at creation).
    const demote = await ws.setWorkspaceMemberRole(
      ctx(),
      admin,
      a.value.id,
      admin.id,
      { role: "workspace_member" }
    );
    expect(demote.ok).toBe(false);
    if (!demote.ok)
      expect(demote.error).toMatchObject({
        kind: "conflict",
        code: "workspaces.cannotChangeOwnRole",
      });
    const remove = await ws.removeWorkspaceMember(
      ctx(),
      admin,
      a.value.id,
      admin.id
    );
    expect(remove.ok).toBe(false);
    if (!remove.ok)
      expect(remove.error.code).toBe("workspaces.cannotRemoveSelf");
  });
});

describe("workspace hub summaries (doc 34)", () => {
  it("attaches bounded project/activity/attention data, scoped to accessible workspaces", async () => {
    const a = await ws.createWorkspace(ctx(), admin, { slug: "hub-a", name: "Hub A" });
    const b = await ws.createWorkspace(ctx(), admin, { slug: "hub-b", name: "Hub B" });
    if (!a.ok || !b.ok) throw new Error("ws setup failed");
    await store.setWorkspaceMember({ workspaceId: a.value.id, userId: alice.id, role: "workspace_admin", createdAt: 0 });

    const pa = await svc.createProject(ctx(), { name: "pa", repo: "r", workspaceId: a.value.id });
    await svc.createProject(ctx(), { name: "pa2", repo: "r", workspaceId: a.value.id });
    if (!pa.ok) throw new Error("project setup failed");
    await store.startRun({ id: "run-a1", pipeline: "p", startedAt: 5000, projectId: pa.value.id });
    await store.finishRun("run-a1", { status: "failed", exitCode: 1, finishedAt: 5001, durationMs: 1 });

    const forAdmin = await ws.listWorkspaces(ctx(), admin);
    const sa = forAdmin.find((w) => w.id === a.value.id);
    expect(sa?.projectCount).toBe(2);
    expect(sa?.lastActivityAt).toBe(5000);
    expect(sa?.activeRunCount).toBe(0);
    expect(sa?.attention).toEqual({ kind: "failed_runs", count: 1 });
    // No runs or projects in B → no attention, zero projects.
    const sb = forAdmin.find((w) => w.id === b.value.id);
    expect(sb?.projectCount).toBe(0);
    expect(sb?.attention).toBeUndefined();

    // A member sees only their workspace, and its summary can't leak B's data.
    const forAlice = await ws.listWorkspaces(ctx(), alice);
    expect(forAlice.map((w) => w.id)).toEqual([a.value.id]);
    expect(forAlice[0]?.projectCount).toBe(2);
  });

  it("degrades to basic selection when the summary query fails", async () => {
    const a = await ws.createWorkspace(ctx(), admin, { slug: "hub-x", name: "Hub X" });
    if (!a.ok) throw new Error("ws setup failed");
    const broken = ctx();
    broken.store = { ...store, workspaceSummaries: async () => { throw new Error("boom"); } } as RunStore;
    const list = await ws.listWorkspaces(broken, admin);
    const sx = list.find((w) => w.id === a.value.id);
    expect(sx?.name).toBe("Hub X");
    expect(sx?.projectCount).toBeUndefined();
  });
});
