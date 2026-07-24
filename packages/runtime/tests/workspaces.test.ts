import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "../src/index.js";
import { DEFAULT_WORKSPACE_ID } from "../src/migrations.js";

let dir: string;
let store: RunStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fw-wsp-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

const project = (id: string, workspaceId: string): Parameters<RunStore["addProject"]>[0] => ({
  id, workspaceId, slug: id, name: id, repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null,
  archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [],
});

describe("workspaces", () => {
  it("migration creates a Default workspace on a fresh store", async () => {
    const ws = await store.getWorkspace(DEFAULT_WORKSPACE_ID);
    expect(ws).not.toBeNull();
    expect(ws).toMatchObject({ slug: "default", name: "Default", archived: false });
    expect((await store.getWorkspaceBySlug("default"))?.id).toBe(DEFAULT_WORKSPACE_ID);
  });

  it("CRUD: create, list, rename, archive", async () => {
    await store.addWorkspace({ id: "ws-platform", slug: "platform", name: "Platform", createdAt: 10 });
    const all = await store.listWorkspaces();
    expect(all.map((w) => w.slug).sort()).toEqual(["default", "platform"]);

    expect(await store.updateWorkspace("ws-platform", { name: "Platform Team", maxConcurrency: 3, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null })).toBe(true);
    expect(await store.getWorkspace("ws-platform")).toMatchObject({ name: "Platform Team", maxConcurrency: 3 });

    expect(await store.setWorkspaceArchived("ws-platform", true)).toBe(true);
    expect((await store.getWorkspace("ws-platform"))?.archived).toBe(true);
    expect(await store.updateWorkspace("nope", { name: "x", maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null })).toBe(false);
  });

  it("membership: add/update role (idempotent), list, scope-by-user, remove", async () => {
    await store.addWorkspace({ id: "ws-a", slug: "a", name: "A", createdAt: 1 });
    await store.setWorkspaceMember({ workspaceId: "ws-a", userId: "u1", role: "workspace_admin", createdAt: 2 });
    await store.setWorkspaceMember({ workspaceId: "ws-a", userId: "u1", role: "workspace_member", createdAt: 2 }); // upsert
    await store.setWorkspaceMember({ workspaceId: DEFAULT_WORKSPACE_ID, userId: "u1", role: "workspace_viewer", createdAt: 3 });

    expect((await store.getWorkspaceMember("ws-a", "u1"))?.role).toBe("workspace_member");
    expect((await store.listWorkspaceMembers("ws-a")).length).toBe(1);
    expect((await store.listWorkspacesForUser("u1")).map((w) => w.id).sort()).toEqual(["ws-a", DEFAULT_WORKSPACE_ID].sort());

    expect(await store.removeWorkspaceMember("ws-a", "u1")).toBe(true);
    expect(await store.getWorkspaceMember("ws-a", "u1")).toBeNull();
    expect((await store.listWorkspacesForUser("u1")).map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID]);
  });

  it("projects carry their workspace; runs snapshot it from the project at enqueue", async () => {
    await store.addWorkspace({ id: "ws-a", slug: "a", name: "A", createdAt: 1 });
    await store.addProject(project("p1", "ws-a"));
    expect((await store.getProject("p1"))?.workspaceId).toBe("ws-a");

    await store.enqueueRun({ id: "r1", pipeline: "p", projectId: "p1", queuedAt: 5 });
    expect((await store.getRun("r1"))?.workspaceId).toBe("ws-a");

    // A project-less (local/uploaded) run has no workspace.
    await store.startRun({ id: "r2", pipeline: "p", startedAt: 6 });
    expect((await store.getRun("r2"))?.workspaceId).toBeNull();
  });

  it("enforces a workspace concurrency cap in the claim loop", async () => {
    await store.addWorkspace({ id: "ws-cap", slug: "cap", name: "Cap", createdAt: 1 });
    await store.updateWorkspace("ws-cap", { name: "Cap", maxConcurrency: 1, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null });
    // Two projects in the SAME capped workspace, each with a queued run.
    await store.addProject(project("pa", "ws-cap"));
    await store.addProject(project("pb", "ws-cap"));
    await store.enqueueRun({ id: "ra", pipeline: "p", projectId: "pa", queuedAt: 1 });
    await store.enqueueRun({ id: "rb", pipeline: "p", projectId: "pb", queuedAt: 2 });

    // First claim runs one; the workspace is now at its cap of 1, so the next claim defers.
    const first = await store.claimNextRun({ workerId: "w1", labels: [], capabilities: [], leaseMs: 1000, now: 100 });
    expect(first?.id).toBe("ra");
    expect(await store.claimNextRun({ workerId: "w2", labels: [], capabilities: [], leaseMs: 1000, now: 101 })).toBeNull();

    // When the first finishes, the workspace frees up and the second becomes claimable.
    await store.finishRun("ra", { status: "success", exitCode: 0, finishedAt: 200, durationMs: 100 });
    expect((await store.claimNextRun({ workerId: "w3", labels: [], capabilities: [], leaseMs: 1000, now: 201 }))?.id).toBe("rb");
  });
});
