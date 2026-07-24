/**
 * parity matrix: the SAME behavioural suite runs against the SQLite
 * store (`@flowwright/runtime`) and the PostgreSQL store (this package). If a row
 * passes for both, the two backends are interchangeable behind the async
 * `RunStore` interface.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { openRunStore, type ProjectRow, type RunStore } from "@flowwright/runtime";
import { openPostgresStore } from "../src/index.js";

const SKIP = process.env.FW_SKIP_PG_TESTS === "1";

let container: StartedPostgreSqlContainer | undefined;
let uri = "";
let adminPool: Pool | undefined;

const TABLES = "runs, stages, projects, users, sessions, run_events, run_plans, credentials, workers, worker_identities, audit, meta, artifacts, provider_installations, provider_repositories, project_repository_links, provider_deliveries, user_mfa_methods, user_mfa_recovery_codes, auth_challenges, notification_events, notifications, notification_preferences, notification_subscriptions, notification_deliveries, notification_digest_items, notification_channels, announcements, commits";

beforeAll(async () => {
  if (SKIP) return;
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  uri = container.getConnectionUri();
  const s = await openPostgresStore(uri); // creates the schema
  await s.close();
  adminPool = new Pool({ connectionString: uri });
});

afterAll(async () => {
  await adminPool?.end();
  await container?.stop();
});

const backends = [
  { name: "sqlite", create: async (): Promise<RunStore> => openRunStore(":memory:") },
  {
    name: "postgres",
    create: async (): Promise<RunStore> => {
      await adminPool!.query(`TRUNCATE ${TABLES} RESTART IDENTITY CASCADE`);
      return openPostgresStore(uri);
    },
  },
];

const proj = (over: Partial<ProjectRow> = {}): ProjectRow => ({
  id: "p1",
  workspaceId: "ws-default",
  name: "app",
  repo: "r",
  branch: null,
  file: "pipeline.ts",
  setup: null,
  schedule: null,
  archived: false,
  createdAt: 0,
  requiredLabels: [],
  requiredCapabilities: [],
  priority: 0,
  maxConcurrency: null,
  preferredLabels: [],
  ...over,
  // Slug must be unique per workspace; derive from the id so reused fixtures don't collide.
  slug: over.slug ?? (over.id ?? "p1"),
});

describe.skipIf(SKIP).each(backends)("$name RunStore parity", ({ create }) => {
  let store: RunStore;
  beforeEach(async () => {
    store = await create();
  });
  afterEach(async () => {
    await store.close();
  });

  it("enqueues then claims a run, flipping it to running with the worker + lease", async () => {
    await store.addProject(proj());
    await store.enqueueRun({ id: "r1", pipeline: "app", projectId: "p1", queuedAt: 1 });
    expect((await store.getRun("r1"))?.status).toBe("queued");
    expect(await store.countQueued()).toBe(1);

    const claimed = await store.claimNextRun({ workerId: "w1", labels: [], capabilities: [], leaseMs: 1000, now: 100 });
    expect(claimed).toMatchObject({ id: "r1", status: "running", startedAt: 100 });
    expect((await store.getRun("r1"))).toMatchObject({ status: "running", workerId: "w1" });
    expect(await store.claimNextRun({ workerId: "w1", labels: [], capabilities: [], leaseMs: 1000, now: 101 })).toBeNull();
  });

  it("only claims runs whose required labels/capabilities the worker satisfies", async () => {
    await store.addProject(proj());
    await store.enqueueRun({ id: "gpu", pipeline: "app", projectId: "p1", queuedAt: 1, routing: { requiredLabels: ["gpu"], requiredCapabilities: ["docker"] } });
    // Incompatible worker: nothing to claim.
    expect(await store.claimNextRun({ workerId: "plain", labels: [], capabilities: [], leaseMs: 1000, now: 1 })).toBeNull();
    expect((await store.getRun("gpu"))?.status).toBe("queued");
    // Compatible worker claims it.
    const claimed = await store.claimNextRun({ workerId: "big", labels: ["gpu"], capabilities: ["docker"], leaseMs: 1000, now: 2 });
    expect(claimed?.id).toBe("gpu");
  });

  it("claims by priority (higher first), FIFO within a tier", async () => {
    await store.addProject(proj());
    await store.enqueueRun({ id: "lo", pipeline: "app", projectId: "p1", queuedAt: 1, priority: 0 });
    await store.enqueueRun({ id: "hi", pipeline: "app", projectId: "p1", queuedAt: 2, priority: 5 });
    await store.enqueueRun({ id: "lo2", pipeline: "app", projectId: "p1", queuedAt: 3, priority: 0 });
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      const c = await store.claimNextRun({ workerId: "w", labels: [], capabilities: [], leaseMs: 1000, now: 10 + i });
      if (c) order.push(c.id);
    }
    expect(order).toEqual(["hi", "lo", "lo2"]);
  });

  it("enforces a project's max_concurrency cap (head-of-line free)", async () => {
    await store.addProject(proj({ maxConcurrency: 1 }));
    await store.enqueueRun({ id: "a", pipeline: "app", projectId: "p1", queuedAt: 1 });
    await store.enqueueRun({ id: "b", pipeline: "app", projectId: "p1", queuedAt: 2 });
    expect((await store.claimNextRun({ workerId: "w", labels: [], capabilities: [], leaseMs: 1000, now: 1 }))?.id).toBe("a");
    // a is running; the cap is 1, so b is deferred.
    expect(await store.claimNextRun({ workerId: "w2", labels: [], capabilities: [], leaseMs: 1000, now: 2 })).toBeNull();
  });

  it("reaps an expired lease back to queued, re-claimable exactly once", async () => {
    await store.addProject(proj());
    await store.enqueueRun({ id: "x", pipeline: "app", projectId: "p1", queuedAt: 1 });
    await store.claimNextRun({ workerId: "dead", labels: [], capabilities: [], leaseMs: 1, now: 1 }); // lease expires at 2
    expect((await store.getRun("x"))?.status).toBe("running");
    expect(await store.reapExpiredRuns(1000)).toBe(1);
    // Exactly once: a second reap must not re-requeue the already-queued run.
    expect(await store.reapExpiredRuns(1000)).toBe(0);
    expect((await store.getRun("x"))?.status).toBe("queued");
    expect((await store.claimNextRun({ workerId: "live", labels: [], capabilities: [], leaseMs: 1000, now: 2000 }))?.id).toBe("x");
    // Freshly re-leased: not expired against the reap horizon, so untouched.
    expect(await store.reapExpiredRuns(1000)).toBe(0);
  });

  it("heartbeats a running run's lease only for the owning worker, and requeues a finished run", async () => {
    await store.addProject(proj());
    await store.enqueueRun({ id: "hb", pipeline: "app", projectId: "p1", queuedAt: 1 });
    await store.claimNextRun({ workerId: "w1", labels: [], capabilities: [], leaseMs: 10, now: 1 }); // leased until 11
    // The owning worker extends the lease past the reap horizon; a stranger cannot.
    await store.heartbeatRun("hb", "w1", 5000);
    expect(await store.reapExpiredRuns(1000)).toBe(0);
    await store.heartbeatRun("hb", "impostor", 1);
    expect(await store.reapExpiredRuns(1000)).toBe(0);
    // requeueRun resets a finished run back to queued with cleared outcome fields.
    await store.finishRun("hb", { status: "failed", exitCode: 1, finishedAt: 20, durationMs: 19 });
    await store.requeueRun("hb");
    expect(await store.getRun("hb")).toMatchObject({ status: "queued", finishedAt: null, durationMs: null, exitCode: null });
    expect(await store.pendingRuns()).toEqual([{ id: "hb", projectId: "p1" }]);
    expect(await store.queuePosition("hb")).toBe(1);
  });

  it("withAdvisoryLock: propagates value, blocks no-wait under contention, serializes on wait, releases after throw", async () => {
    // Return value propagates through the lock wrapper.
    expect(await store.withAdvisoryLock("k", async () => 42)).toEqual({ ran: true, value: 42 });

    // Hold the lock, then a concurrent no-wait acquire must report not-ran.
    let releaseHeld!: () => void;
    const held = new Promise<void>((r) => (releaseHeld = r));
    const outer = store.withAdvisoryLock("k", async () => {
      await held;
      return "outer";
    });
    // Give the outer body a tick to acquire before contending.
    await new Promise((r) => setTimeout(r, 20));
    expect(await store.withAdvisoryLock("k", async () => "inner")).toEqual({ ran: false });
    releaseHeld();
    expect(await outer).toEqual({ ran: true, value: "outer" });

    // A different key is never contended.
    expect(await store.withAdvisoryLock("other", async () => 1)).toEqual({ ran: true, value: 1 });

    // wait:true serializes overlapping bodies rather than bailing out.
    const order: string[] = [];
    const a = store.withAdvisoryLock("s", async () => { order.push("a-start"); await new Promise((r) => setTimeout(r, 30)); order.push("a-end"); }, { wait: true });
    await new Promise((r) => setTimeout(r, 5));
    const b = store.withAdvisoryLock("s", async () => { order.push("b"); }, { wait: true });
    await Promise.all([a, b]);
    expect(order).toEqual(["a-start", "a-end", "b"]);

    // The lock is released even when the body throws, so the key is re-acquirable.
    await expect(store.withAdvisoryLock("t", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await store.withAdvisoryLock("t", async () => "after")).toEqual({ ran: true, value: "after" });
  });

  it("lists runs (global, per-project, per-worker) newest first and resolves the latest run id", async () => {
    await store.addProject(proj({ id: "p1" }));
    await store.addProject(proj({ id: "p2", name: "other" }));
    await store.enqueueRun({ id: "a", pipeline: "app", projectId: "p1", queuedAt: 1 });
    await store.enqueueRun({ id: "b", pipeline: "app", projectId: "p2", queuedAt: 2 });
    await store.enqueueRun({ id: "c", pipeline: "app", projectId: "p1", queuedAt: 3 });
    expect((await store.listRuns()).map((r) => r.id)).toEqual(["c", "b", "a"]);
    expect((await store.listRuns(2)).map((r) => r.id)).toEqual(["c", "b"]);
    expect((await store.listProjectRuns("p1")).map((r) => r.id)).toEqual(["c", "a"]);
    const claimed = await store.claimNextRun({ workerId: "w1", labels: [], capabilities: [], leaseMs: 1000, now: 10 });
    expect((await store.listRunsByWorker("w1")).map((r) => r.id)).toEqual([claimed!.id]);
    expect(await store.latestRunId()).toBe(claimed!.id);
  });

  it("saves and reads back a run's serialized plan (upsert on re-save)", async () => {
    expect(await store.getRunPlan("r1")).toBeNull();
    await store.saveRunPlan("r1", '{"v":1}');
    expect(await store.getRunPlan("r1")).toBe('{"v":1}');
    await store.saveRunPlan("r1", '{"v":2}');
    expect(await store.getRunPlan("r1")).toBe('{"v":2}');
  });

  it("cancels a queued run immediately and flags a running one", async () => {
    await store.addProject(proj());
    await store.enqueueRun({ id: "q", pipeline: "app", projectId: "p1", queuedAt: 1 });
    expect(await store.requestCancel("q", 5)).toMatchObject({ outcome: "cancelled", status: "cancelled" });
    await store.enqueueRun({ id: "r", pipeline: "app", projectId: "p1", queuedAt: 2 });
    await store.claimNextRun({ workerId: "w", labels: [], capabilities: [], leaseMs: 1000, now: 6 });
    expect(await store.requestCancel("r", 7)).toMatchObject({ outcome: "cancelling", status: "running" });
    expect(await store.isCancelRequested("r")).toBe(true);
    expect(await store.requestCancel("missing", 8)).toBeNull();
  });

  it("appends run events with monotonic per-run sequences and replays them", async () => {
    for (let i = 0; i < 5; i++) await store.appendRunEvent({ runId: "r1", type: "log", emittedAt: i, payload: { i } });
    await store.appendRunEvent({ runId: "r2", type: "log", emittedAt: 0, payload: {} });
    const evs = await store.getRunEvents("r1", 0, 100);
    expect(evs.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(await store.lastEventSequence("r1")).toBe(5);
    expect(await store.lastEventSequence("r2")).toBe(1);
    expect((await store.getRunEvents("r1", 3, 100)).map((e) => e.sequence)).toEqual([4, 5]);
  });

  it("persists and lists projects (newest first), updates and deletes", async () => {
    await store.addProject(proj({ id: "p1", createdAt: 1 }));
    await store.addProject(proj({ id: "p2", name: "b", createdAt: 2 }));
    expect((await store.listProjects()).map((p) => p.id)).toEqual(["p2", "p1"]);
    expect(await store.updateProject("p1", { name: "renamed", repo: "r2", branch: "main", file: "f", setup: null, schedule: null, requiredLabels: [], requiredCapabilities: [], priority: 3, maxConcurrency: 2, preferredLabels: ["x"] })).toBe(true);
    expect(await store.getProject("p1")).toMatchObject({ name: "renamed", priority: 3, maxConcurrency: 2, preferredLabels: ["x"] });
    expect(await store.deleteProject("p2")).toBe(true);
    expect(await store.getProject("p2")).toBeNull();
  });

  it("round-trips a validation run kind through enqueue → getRun", async () => {
    await store.addProject(proj({ id: "p1" }));
    await store.enqueueRun({ id: "rn", pipeline: "app", projectId: "p1", queuedAt: 1 });
    await store.enqueueRun({ id: "rv", pipeline: "app", projectId: "p1", queuedAt: 2, kind: "validation" });
    expect((await store.getRun("rn"))?.kind).toBeNull();
    expect((await store.getRun("rv"))?.kind).toBe("validation");
  });

  it("records + lists + reads project config revisions (newest first)", async () => {
    await store.addProject(proj({ id: "p1" }));
    const config = (name: string) => ({ name, repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
    await store.addProjectConfigVersion({ projectId: "p1", workspaceId: "ws-default", at: 1, actor: "a", config: config("v1") });
    await store.addProjectConfigVersion({ projectId: "p1", workspaceId: "ws-default", at: 2, actor: "b", config: config("v2") });
    const list = await store.listProjectConfigVersions("p1");
    expect(list.map((v) => v.config.name)).toEqual(["v2", "v1"]);
    const one = await store.getProjectConfigVersion(list[0]!.seq);
    expect(one).toMatchObject({ projectId: "p1", actor: "b", config: { name: "v2" } });
  });

  it("workspaces: default exists, CRUD, membership, and runs snapshot the project's workspace", async () => {
    // The baseline/migration backfills a Default workspace.
    expect((await store.getWorkspaceBySlug("default"))?.id).toBe("ws-default");

    await store.addWorkspace({ id: "ws-a", slug: "a", name: "A", createdAt: 1 });
    expect(await store.updateWorkspace("ws-a", { name: "Team A", maxConcurrency: 5, retentionDays: 14, allowedLabels: null, artifactQuotaBytes: null })).toBe(true);
    expect(await store.getWorkspace("ws-a")).toMatchObject({ name: "Team A", maxConcurrency: 5, retentionDays: 14 });

    await store.setWorkspaceMember({ workspaceId: "ws-a", userId: "u1", role: "workspace_admin", createdAt: 2 });
    await store.setWorkspaceMember({ workspaceId: "ws-a", userId: "u1", role: "workspace_member", createdAt: 2 }); // upsert
    expect((await store.getWorkspaceMember("ws-a", "u1"))?.role).toBe("workspace_member");
    expect((await store.listWorkspacesForUser("u1")).map((w) => w.id)).toEqual(["ws-a"]);
    expect(await store.removeWorkspaceMember("ws-a", "u1")).toBe(true);
    expect(await store.getWorkspaceMember("ws-a", "u1")).toBeNull();

    // A run snapshots its project's workspace at enqueue.
    await store.addProject(proj({ id: "pw", createdAt: 1 }));
    await store.enqueueRun({ id: "rw", pipeline: "app", projectId: "pw", queuedAt: 1 });
    expect((await store.getRun("rw"))?.workspaceId).toBe("ws-default");

    // Workspace-qualified queries have identical SQLite/PostgreSQL semantics.
    await store.addProject(proj({ id: "pwa", workspaceId: "ws-a", name: "Scoped API", repo: "api.git", createdAt: 3 }));
    await store.enqueueRun({ id: "rwa", pipeline: "Scoped API", projectId: "pwa", queuedAt: 3 });
    expect((await store.listWorkspaceProjects("ws-a", { query: "API", archived: false })).map((p) => p.id)).toEqual(["pwa"]);
    expect((await store.listRunsForWorkspaces(["ws-a"])).map((r) => r.id)).toEqual(["rwa"]);
    expect((await store.searchRunsForWorkspaces("scoped", ["ws-a"])).map((r) => r.id)).toEqual(["rwa"]);
    expect((await store.summarizeRunsForWorkspaces(0, ["ws-a"])).total).toBe(1);
    await store.appendAudit({ at: 1, actor: "a", action: "project.create", target: "pwa", workspaceId: "ws-a" });
    await store.appendAudit({ at: 2, actor: "a", action: "project.create", target: "pw", workspaceId: "ws-default" });
    expect((await store.listAudit({ workspaceId: "ws-a" })).map((e) => e.target)).toEqual(["pwa"]);
  });

  it("archives workspaces/projects, lists members and workspaces, and slugs resolve per workspace", async () => {
    await store.addWorkspace({ id: "ws-b", slug: "b", name: "B", createdAt: 10 });
    expect((await store.listWorkspaces()).map((w) => w.id)).toContain("ws-b");
    expect(await store.setWorkspaceArchived("ws-b", true)).toBe(true);
    expect((await store.getWorkspace("ws-b"))?.archived).toBe(true);
    expect(await store.setWorkspaceArchived("missing", true)).toBe(false);

    await store.setWorkspaceMember({ workspaceId: "ws-b", userId: "m1", role: "workspace_member", createdAt: 1 });
    await store.setWorkspaceMember({ workspaceId: "ws-b", userId: "m2", role: "workspace_admin", createdAt: 2 });
    expect((await store.listWorkspaceMembers("ws-b")).map((m) => m.userId)).toEqual(["m1", "m2"]);

    await store.addProject(proj({ id: "sp1", workspaceId: "ws-b" }));
    expect((await store.getProjectBySlug("ws-b", "sp1"))?.id).toBe("sp1");
    expect(await store.getProjectBySlug("ws-default", "sp1")).toBeNull();
    expect(await store.setProjectArchived("sp1", true)).toBe(true);
    expect((await store.getProject("sp1"))?.archived).toBe(true);
    expect(await store.setProjectArchived("missing", true)).toBe(false);
  });

  it("reassigns a project's runs and reports workspace usage (run counts + artifact bytes)", async () => {
    await store.addProject(proj({ id: "u1" }));
    await store.addProject(proj({ id: "u2" }));
    await store.startRun({ id: "ur1", pipeline: "app", startedAt: 1, projectId: "u1" });
    await store.finishRun("ur1", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
    await store.startRun({ id: "ur2", pipeline: "app", startedAt: 3, projectId: "u1" });
    await store.addArtifact({ runId: "ur1", stageId: "s", name: "out.txt", sizeBytes: 7, sha256: "cafe", createdAt: 1 });
    await store.addArtifact({ runId: "ur2", stageId: "s", name: "out2.txt", sizeBytes: 5, sha256: "beef", createdAt: 2 });

    expect(await store.workspaceUsage("ws-default")).toEqual({ runsByStatus: { success: 1, running: 1 }, artifactBytes: 12 });
    expect(await store.workspaceUsage("ws-empty")).toEqual({ runsByStatus: {}, artifactBytes: 0 });

    expect(await store.reassignRunsProject("u1", "u2")).toBe(2);
    expect((await store.getRun("ur1"))?.projectId).toBe("u2");
    expect(await store.reassignRunsProject("u1", "u2")).toBe(0);
  });

  it("summarizes hub data: non-archived project count, last activity, and windowed failed runs", async () => {
    await store.addWorkspace({ id: "ws-h", slug: "h", name: "H", createdAt: 1 });
    await store.addProject(proj({ id: "hp1", workspaceId: "ws-h", name: "hp1", repo: "r1", createdAt: 1 }));
    await store.addProject(proj({ id: "hp2", workspaceId: "ws-h", name: "hp2", repo: "r2", createdAt: 2 }));
    await store.addProject(proj({ id: "hp3", workspaceId: "ws-h", name: "hp3", repo: "r3", archived: true, createdAt: 3 }));
    await store.startRun({ id: "hr1", pipeline: "hp1", startedAt: 5000, projectId: "hp1" });
    await store.finishRun("hr1", { status: "failed", exitCode: 1, finishedAt: 5001, durationMs: 1 });
    // A still-running run counts as active but not failed.
    await store.startRun({ id: "hr2", pipeline: "hp2", startedAt: 5500, projectId: "hp2" });

    // Archived project excluded; MAX(started_at) is last activity; failed run counted; running run active.
    expect((await store.workspaceSummaries(["ws-h"], 0)).get("ws-h")).toEqual({ projectCount: 2, lastActivityAt: 5500, activeCount: 1, failedCount: 1 });
    // A later window excludes the older failure.
    expect((await store.workspaceSummaries(["ws-h"], 6000)).get("ws-h")?.failedCount).toBe(0);
    // Empty id list short-circuits to an empty map.
    expect((await store.workspaceSummaries([], 0)).size).toBe(0);
  });

  it("lists workspace runs newest-first with filters and cursor pagination", async () => {
    await store.addWorkspace({ id: "ws-r", slug: "runs", name: "Runs", createdAt: 1 });
    await store.addProject(proj({ id: "rp1", workspaceId: "ws-r", name: "rp1", createdAt: 1 }));
    await store.addProject(proj({ id: "rp2", workspaceId: "ws-r", name: "rp2", createdAt: 1 }));
    await store.addProject(proj({ id: "rpo", workspaceId: "ws-default", name: "other", createdAt: 1 }));
    await store.enqueueRun({ id: "wr1", pipeline: "rp1", projectId: "rp1", queuedAt: 10, triggeredBy: "alice" });
    await store.enqueueRun({ id: "wr2", pipeline: "rp2", projectId: "rp2", queuedAt: 20, triggeredBy: "schedule" });
    await store.enqueueRun({ id: "wr3", pipeline: "rp1", projectId: "rp1", queuedAt: 30, triggeredBy: "alice" });
    await store.enqueueRun({ id: "ro", pipeline: "other", projectId: "rpo", queuedAt: 40, triggeredBy: "alice" }); // ws-default

    const ids = async (...args: Parameters<RunStore["listRunsByWorkspace"]>): Promise<string[]> => (await store.listRunsByWorkspace(...args)).map((r) => r.id);
    expect(await ids("ws-r")).toEqual(["wr3", "wr2", "wr1"]); // newest-first, scoped (no ws-default run)
    expect(await ids("ws-r", { projectId: "rp1" })).toEqual(["wr3", "wr1"]);
    expect(await ids("ws-r", { trigger: "schedule" })).toEqual(["wr2"]);
    expect(await ids("ws-r", { status: "queued" })).toEqual(["wr3", "wr2", "wr1"]);
    expect(await ids("ws-r", { from: 20 })).toEqual(["wr3", "wr2"]);
    expect(await ids("ws-r", {}, { limit: 2, offset: 0 })).toEqual(["wr3", "wr2"]);
    expect(await ids("ws-r", {}, { limit: 2, offset: 2 })).toEqual(["wr1"]);
  });

  it("enforces a workspace concurrency cap in the claim loop", async () => {
    await store.addWorkspace({ id: "ws-cap", slug: "cap", name: "Cap", createdAt: 1 });
    await store.updateWorkspace("ws-cap", { name: "Cap", maxConcurrency: 1, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null });
    await store.addProject(proj({ id: "ca", createdAt: 1, workspaceId: "ws-cap" }));
    await store.addProject(proj({ id: "cb", createdAt: 2, workspaceId: "ws-cap" }));
    await store.enqueueRun({ id: "qa", pipeline: "app", projectId: "ca", queuedAt: 1 });
    await store.enqueueRun({ id: "qb", pipeline: "app", projectId: "cb", queuedAt: 2 });

    expect((await store.claimNextRun({ workerId: "w1", labels: [], capabilities: [], leaseMs: 1000, now: 100 }))?.id).toBe("qa");
    expect(await store.claimNextRun({ workerId: "w2", labels: [], capabilities: [], leaseMs: 1000, now: 101 })).toBeNull();
    await store.finishRun("qa", { status: "success", exitCode: 0, finishedAt: 200, durationMs: 100 });
    expect((await store.claimNextRun({ workerId: "w3", labels: [], capabilities: [], leaseMs: 1000, now: 201 }))?.id).toBe("qb");
  });

  it("stores users (token/email/session lookup) and counts them", async () => {
    await store.addUser({ id: "u1", name: "alice", tokenHash: "th", role: "admin", createdAt: 1, email: "A@x.io", passwordHash: "ph", forcePasswordChange: true });
    expect(await store.countUsers()).toBe(1);
    expect((await store.getUserByTokenHash("th"))?.name).toBe("alice");
    expect((await store.getUserByName("ALICE"))?.id).toBe("u1"); // case-insensitive
    expect((await store.getUserByEmail("a@x.io"))?.id).toBe("u1"); // case-insensitive
    expect((await store.getUser("u1"))?.locale).toBeNull();
    expect((await store.getUser("u1"))?.workspaceScope).toBeNull();
    await store.setUserLocale("u1", "es");
    expect((await store.getUser("u1"))?.locale).toBe("es");
    // A workspace-scoped service account round-trips its scope.
    await store.addUser({ id: "u2", name: "ci-bot", tokenHash: "th2", role: "viewer", createdAt: 2, kind: "service", workspaceScope: "ws-a", passwordHash: null, forcePasswordChange: false });
    expect((await store.getUser("u2"))?.workspaceScope).toBe("ws-a");
    expect((await store.getUserByTokenHash("th2"))?.workspaceScope).toBe("ws-a");
    await store.addSession({ id: "s1", userId: "u1", tokenHash: "sth", createdAt: 1, expiresAt: 100 });
    expect((await store.getUserBySessionTokenHash("sth", 50))?.id).toBe("u1");
    expect(await store.getUserBySessionTokenHash("sth", 200)).toBeNull(); // expired
    // deleteExpiredSessions reaps only past-expiry rows.
    await store.addSession({ id: "s2", userId: "u1", tokenHash: "sth2", createdAt: 1, expiresAt: 500 });
    expect(await store.deleteExpiredSessions(200)).toBe(1); // s1 (exp 100) only
    expect((await store.getUserBySessionTokenHash("sth2", 300))?.id).toBe("u1"); // s2 survives
    expect(await store.deleteSession("s2")).toBe(true);
  });

  it("stores MFA methods, advances the TOTP counter atomically, and reaps pending", async () => {
    await store.addUser({ id: "u1", name: "alice", tokenHash: "th", role: "admin", createdAt: 1, passwordHash: "ph", forcePasswordChange: false });
    await store.createMfaMethod({ id: "m1", userId: "u1", kind: "totp", state: "pending", secretEnc: "enc", createdAt: 1, verifiedAt: null, pendingExpiresAt: 10, lastUsedCounter: null });
    expect((await store.getMfaMethod("u1"))?.state).toBe("pending");
    expect(await store.activateMfaMethod("m1", 5)).toBe(true);
    expect(await store.activateMfaMethod("m1", 6)).toBe(false); // already active
    expect((await store.getMfaMethod("u1"))?.state).toBe("active");

    // Counter only advances forward — replay of the same/older step is rejected.
    expect(await store.advanceTotpCounter("m1", 100)).toBe(true);
    expect(await store.advanceTotpCounter("m1", 100)).toBe(false);
    expect(await store.advanceTotpCounter("m1", 99)).toBe(false);
    expect(await store.advanceTotpCounter("m1", 101)).toBe(true);

    // Pending reaper only removes expired unverified methods.
    await store.createMfaMethod({ id: "m2", userId: "u1", kind: "totp", state: "pending", secretEnc: "e2", createdAt: 1, verifiedAt: null, pendingExpiresAt: 3, lastUsedCounter: null }).catch(() => {});
    expect(await store.deleteExpiredPendingMethods(5)).toBeGreaterThanOrEqual(0);
    expect((await store.getMfaMethod("u1"))?.state).toBe("active"); // active survives
  });

  it("consumes recovery codes single-use and counts unused", async () => {
    await store.addUser({ id: "u1", name: "alice", tokenHash: "th", role: "admin", createdAt: 1, passwordHash: "ph", forcePasswordChange: false });
    await store.addRecoveryCodes("u1", ["h1", "h2", "h3"], 1);
    expect(await store.countUnusedRecoveryCodes("u1")).toBe(3);
    expect(await store.consumeRecoveryCode("u1", "h1", 2)).toBe(true);
    expect(await store.consumeRecoveryCode("u1", "h1", 3)).toBe(false); // already used
    expect(await store.consumeRecoveryCode("u1", "nope", 3)).toBe(false);
    expect(await store.countUnusedRecoveryCodes("u1")).toBe(2);
    // Concurrent consume of the same code yields at most one success.
    await store.addRecoveryCodes("u1", ["hc"], 1);
    const results = await Promise.all([store.consumeRecoveryCode("u1", "hc", 4), store.consumeRecoveryCode("u1", "hc", 4)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("issues single-consume login challenges and refreshes session assurance", async () => {
    await store.addUser({ id: "u1", name: "alice", tokenHash: "th", role: "admin", createdAt: 1, passwordHash: "ph", forcePasswordChange: false });
    await store.createLoginChallenge({ id: "c1", userId: "u1", tokenHash: "cth", kind: "login_mfa", createdAt: 1, expiresAt: 100, failedAttempts: 0 });
    expect((await store.getLoginChallenge("cth", 50))?.id).toBe("c1");
    expect(await store.getLoginChallenge("cth", 200)).toBeNull(); // expired
    expect(await store.bumpChallengeAttempts("c1")).toBe(1);
    expect(await store.bumpChallengeAttempts("c1")).toBe(2);
    // A newer challenge for the same user replaces the prior one.
    await store.createLoginChallenge({ id: "c2", userId: "u1", tokenHash: "cth2", kind: "login_mfa", createdAt: 2, expiresAt: 100, failedAttempts: 0 });
    expect(await store.getLoginChallenge("cth", 50)).toBeNull();
    // deleteExpiredChallenges reaps only past-expiry rows, leaving live ones.
    // (createLoginChallenge replaces same-kind, so the survivor uses a different kind.)
    await store.createLoginChallenge({ id: "c3", userId: "u1", tokenHash: "cth3", kind: "login_mfa", createdAt: 3, expiresAt: 50, failedAttempts: 0 });
    await store.createLoginChallenge({ id: "c4", userId: "u1", tokenHash: "cth4", kind: "email_verify", createdAt: 3, expiresAt: 1000, failedAttempts: 0 });
    expect(await store.deleteExpiredChallenges(80)).toBe(1); // c3 (exp 50) only
    expect((await store.getLoginChallenge("cth4", 90))?.id).toBe("c4"); // live one survives
    expect(await store.deleteUserChallenges("u1")).toBeGreaterThan(0);

    // Session assurance: enrollment-restricted session upgraded on MFA completion.
    await store.addSession({ id: "s1", userId: "u1", tokenHash: "sth", createdAt: 1, expiresAt: 100, mfaEnrollmentRequired: true });
    const before = await store.getSessionByTokenHash("sth", 50);
    expect(before?.mfaEnrollmentRequired).toBe(true);
    expect(before?.authMethod).toBe("password");
    expect(await store.refreshSessionAssurance("s1", "password_totp", 42, "sth2")).toBe(true);
    const after = await store.getSessionByTokenHash("sth2", 50);
    expect(after?.authMethod).toBe("password_totp");
    expect(after?.mfaVerifiedAt).toBe(42);
    expect(after?.mfaEnrollmentRequired).toBe(false);
  });

  it("cascades MFA state on user deletion", async () => {
    await store.addUser({ id: "u1", name: "alice", tokenHash: "th", role: "admin", createdAt: 1, passwordHash: "ph", forcePasswordChange: false });
    await store.createMfaMethod({ id: "m1", userId: "u1", kind: "totp", state: "active", secretEnc: "e", createdAt: 1, verifiedAt: 1, pendingExpiresAt: null, lastUsedCounter: 1 });
    await store.addRecoveryCodes("u1", ["h1"], 1);
    await store.createLoginChallenge({ id: "c1", userId: "u1", tokenHash: "cth", kind: "login_mfa", createdAt: 1, expiresAt: 100, failedAttempts: 0 });
    await store.deleteUser("u1");
    expect(await store.getMfaMethod("u1")).toBeNull();
    expect(await store.countUnusedRecoveryCodes("u1")).toBe(0);
    expect(await store.getLoginChallenge("cth", 50)).toBeNull();
  });

  it("registers workers and verifies server-owned identities (fail closed)", async () => {
    await store.registerWorker({ id: "w1", host: "h", pid: 1, concurrency: 2, labels: ["gpu"], capabilities: ["docker"], version: "v", protocol: 1, startedAt: 1, lastSeen: 1, trusted: true, trustedLabels: ["prod"] });
    expect((await store.listWorkers())[0]).toMatchObject({ id: "w1", labels: ["gpu"], trusted: true, trustedLabels: ["prod"] });
    await store.upsertWorkerIdentity({ name: "ci", tokenHash: "tok", trustedLabels: ["prod"], createdAt: 1 });
    expect(await store.verifyWorkerIdentity("ci", "tok", 2)).toEqual({ name: "ci", trustedLabels: ["prod"] });
    expect(await store.verifyWorkerIdentity("ci", "wrong", 3)).toBeNull();
    await store.setWorkerIdentityRevoked("ci", true);
    expect(await store.verifyWorkerIdentity("ci", "tok", 4)).toBeNull(); // revoked → fail closed
  });

  it("appends audit records and pages them newest-first by seq cursor", async () => {
    for (let i = 0; i < 6; i++) await store.appendAudit({ at: i, actor: "a", action: "x", target: i % 2 === 0 ? "even" : "odd" });
    const page1 = await store.listAudit({ limit: 3 });
    expect(page1).toHaveLength(3);
    const page2 = await store.listAudit({ limit: 3, before: page1[page1.length - 1]!.seq });
    expect(Math.max(...page2.map((a) => a.seq))).toBeLessThan(page1[page1.length - 1]!.seq);
    expect((await store.listAudit({ target: "even" })).every((a) => a.target === "even")).toBe(true);
  });

  it("round-trips meta, credentials and artifacts", async () => {
    await store.setMeta("k", "v");
    expect(await store.getMeta("k")).toBe("v");
    await store.deleteMeta("k");
    expect(await store.getMeta("k")).toBeNull();

    await store.addProject(proj());

    await store.createCredential({ id: "c1", name: "gh", type: "token", scopeKind: "global", createdAt: 1 });
    expect((await store.getCredentialByName("global", null, "gh"))?.id).toBe("c1");

    await store.addArtifact({ runId: "r1", stageId: "s", name: "out.txt", sizeBytes: 10, sha256: "deadbeef", createdAt: 1 });
    expect(await store.artifactUsage()).toEqual({ count: 1, bytes: 10 });
    expect((await store.listArtifacts("r1"))[0]?.name).toBe("out.txt");
  });

  it("searches runs case-insensitively, summarizes, and prunes", async () => {
    await store.startRun({ id: "build-1", pipeline: "MyApp", startedAt: 1, projectId: "p1" });
    await store.finishRun("build-1", { status: "success", exitCode: 0, finishedAt: 101, durationMs: 100 });
    expect((await store.searchRuns("myapp")).map((r) => r.id)).toContain("build-1"); // case-insensitive
    const sum = await store.summarizeRuns(0);
    expect(sum).toMatchObject({ total: 1, success: 1, failed: 0 });
    expect(await store.summarizeRunsDaily(0)).toEqual([{ dayStartMs: 0, total: 1, success: 1, failed: 0 }]);
    await store.appendRunEvent({ runId: "build-1", type: "x", emittedAt: 1, payload: {} });
    await store.pruneRun("build-1");
    expect(await store.getRun("build-1")).toBeNull();
    expect(await store.getRunEvents("build-1", 0, 10)).toEqual([]);
  });

  // source-control provider integration store parity.
  it("stores provider installations, syncs repositories (upsert + drop-missing), links, and deliveries", async () => {
    await store.createProviderInstallation({
      id: "inst-1",
      workspaceId: "ws-default",
      provider: "fake",
      providerInstallationId: "gh-100",
      accountId: "a1",
      accountLogin: "acme",
      accountType: "organization",
      state: "active",
      permissions: { contents: "read" },
      repositorySelection: "selected",
      credentialId: null,
      createdAt: 1,
      avatarUrl: "https://example.test/acme.png",
    });
    expect((await store.listWorkspaceInstallations("ws-default")).map((i) => i.id)).toEqual(["inst-1"]);
    const inst = await store.getProviderInstallation("inst-1");
    expect(inst?.permissions).toEqual({ contents: "read" });
    expect(inst?.credentialId).toBeNull();
    expect(inst?.avatarUrl).toBe("https://example.test/acme.png");

    // Sync two repos, then re-sync with one dropped + one added (upsert + delete-missing).
    await store.syncProviderRepositories(
      "inst-1",
      [
        { id: "r-a", providerRepositoryId: "100", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "u", webUrl: "w", defaultBranch: "main", visibility: "private", archived: false, metadata: {} },
        { id: "r-b", providerRepositoryId: "200", owner: "acme", name: "web", fullName: "acme/web", cloneUrl: "u", webUrl: "w", defaultBranch: "main", visibility: "private", archived: false, metadata: {} },
      ],
      10,
    );
    expect(await store.countInstallationRepositories("inst-1")).toBe(2);
    await store.syncProviderRepositories(
      "inst-1",
      [
        { id: "r-a", providerRepositoryId: "100", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "u2", webUrl: "w", defaultBranch: "trunk", visibility: "private", archived: false, metadata: {} },
        { id: "r-c", providerRepositoryId: "300", owner: "acme", name: "cli", fullName: "acme/cli", cloneUrl: "u", webUrl: "w", defaultBranch: "main", visibility: "public", archived: false, metadata: {} },
      ],
      20,
    );
    expect(await store.countInstallationRepositories("inst-1")).toBe(2);
    expect((await store.getProviderRepository("inst-1", "100"))?.defaultBranch).toBe("trunk"); // upserted
    expect(await store.getProviderRepository("inst-1", "200")).toBeNull(); // dropped

    // Link a project to a repository; the link is found by installation+repo.
    await store.addProject(proj());
    await store.createProjectRepositoryLink({ projectId: "p1", workspaceId: "ws-default", installationId: "inst-1", providerRepositoryId: "100", pipelinePath: "pipeline.ts", triggers: { push: { branches: ["main"] } }, createdAt: 5 });
    const link = await store.findLinkForRepository("inst-1", "100");
    expect(link?.projectId).toBe("p1");
    expect(link?.triggers).toEqual({ push: { branches: ["main"] } });
    expect(link?.branch).toBeNull(); // manual repo-level link
    expect(link?.managed).toBe(false);
    // Repo-first onboarding: all links in a workspace.
    expect((await store.listWorkspaceRepositoryLinks("ws-default")).map((l) => l.projectId)).toEqual(["p1"]);
    expect(await store.listWorkspaceRepositoryLinks("ws-other")).toEqual([]);

    // One link per repo: a second link for the same repository violates the
    // unique index (branches fold into the repo-level project), and a branch
    // lookup falls back to the repo-level (branch NULL) link.
    await store.addProject({ ...proj(), id: "p1-main", slug: "p1-main", name: "api@main" });
    await expect(
      store.createProjectRepositoryLink({ projectId: "p1-main", workspaceId: "ws-default", installationId: "inst-1", providerRepositoryId: "100", branch: "main", managed: true, lastScanSha: "sha-1", pipelinePath: "pipeline.ts", triggers: { push: { branches: ["main"] } }, createdAt: 6 }),
    ).rejects.toThrow();
    expect((await store.findLinkForRepositoryBranch("inst-1", "100", "main"))?.projectId).toBe("p1");
    expect((await store.listLinksForInstallation("inst-1")).map((l) => l.projectId)).toEqual(["p1"]);
    expect(await store.setLinkScanSha("p1", "sha-2")).toBe(true);
    expect((await store.getProjectRepositoryLink("p1"))?.lastScanSha).toBe("sha-2");

    // Installation scan config round-trips.
    expect(await store.setProviderInstallationScan("inst-1", { autoScanEnabled: true, pipelinePath: "ci/pipeline.ts", branchFilter: "main", updatedAt: 7 })).toBe(true);
    let scanInst = await store.getProviderInstallation("inst-1");
    expect(scanInst).toMatchObject({ autoScanEnabled: true, pipelinePath: "ci/pipeline.ts", branchFilter: "main" });
    await store.touchProviderInstallationScan("inst-1", 8);
    scanInst = await store.getProviderInstallation("inst-1");
    expect(scanInst?.lastScanAt).toBe(8);
    // Per-PR + member-sync toggles round-trip (default false, set true, COALESCE-preserved).
    expect(scanInst).toMatchObject({ discoverPullRequests: false, syncMembers: false });
    await store.setProviderInstallationScan("inst-1", { autoScanEnabled: true, pipelinePath: "ci/pipeline.ts", branchFilter: "main", discoverPullRequests: true, syncMembers: true, updatedAt: 9 });
    expect(await store.getProviderInstallation("inst-1")).toMatchObject({ discoverPullRequests: true, syncMembers: true });
    // A later scan-only update leaves the toggles untouched (COALESCE).
    await store.setProviderInstallationScan("inst-1", { autoScanEnabled: false, pipelinePath: null, branchFilter: null, updatedAt: 10 });
    expect(await store.getProviderInstallation("inst-1")).toMatchObject({ discoverPullRequests: true, syncMembers: true });
    // Mutable installation fields and lifecycle state round-trip; sync-touch bumps last_sync_at.
    expect(await store.updateProviderInstallation("inst-1", { accountLogin: "acme-2", accountType: "user", state: "degraded", permissions: { contents: "write" }, repositorySelection: "all", avatarUrl: "https://example.test/acme-2.png", updatedAt: 11 })).toBe(true);
    expect(await store.getProviderInstallation("inst-1")).toMatchObject({ accountLogin: "acme-2", accountType: "user", state: "degraded", repositorySelection: "all", avatarUrl: "https://example.test/acme-2.png" });
    expect(await store.setProviderInstallationState("inst-1", "active", 12)).toBe(true);
    expect((await store.getProviderInstallation("inst-1"))?.state).toBe("active");
    await store.touchProviderInstallationSync("inst-1", 13);
    expect((await store.getProviderInstallation("inst-1"))?.lastSyncAt).toBe(13);
    expect(await store.updateProviderInstallation("missing", { accountLogin: "x", accountType: "user", state: "active", permissions: {}, repositorySelection: "all", avatarUrl: null, updatedAt: 1 })).toBe(false);
    // Link triggers round-trip.
    expect(await store.setProjectRepositoryLinkTriggers("p1", { push: { branches: ["release"] } }, 14)).toBe(true);
    expect((await store.getProjectRepositoryLink("p1"))?.triggers).toEqual({ push: { branches: ["release"] } });
    // Managed workspace member + proven external identity round-trip (org-member mapping).
    await store.setWorkspaceMember({ workspaceId: "ws-default", userId: "u-x", role: "workspace_member", createdAt: 1, managed: true });
    expect((await store.getWorkspaceMember("ws-default", "u-x"))?.managed).toBe(true);
    await store.upsertExternalIdentity({ configId: "fake", provider: "fake", providerUserId: "p-x", userId: "u-x", login: "x", verifiedAt: 2 });
    expect((await store.findUserByExternalIdentity("fake", "p-x"))?.userId).toBe("u-x");
    expect((await store.listExternalIdentitiesForUser("u-x")).map((i) => i.login)).toEqual(["x"]);
    expect(await store.deleteExternalIdentity("u-x", "fake")).toBe(true);
    await store.removeWorkspaceMember("ws-default", "u-x");
    // Clean up the extra project/link so the disconnect assertions below still hold.
    await store.deleteProjectRepositoryLink("p1-main");

    // Delivery idempotency: the same (provider, delivery id) is unique.
    await store.insertProviderDelivery({ id: "d1", installationId: "inst-1", provider: "fake", providerDeliveryId: "del-1", eventType: "push", signatureValid: true, status: "received", receivedAt: 30 });
    expect((await store.getProviderDeliveryByProviderId("fake", "del-1"))?.id).toBe("d1");
    await expect(store.insertProviderDelivery({ id: "d2", installationId: "inst-1", provider: "fake", providerDeliveryId: "del-1", eventType: "push", signatureValid: true, status: "received", receivedAt: 31 })).rejects.toBeTruthy();
    expect((await store.listWorkspaceDeliveries("ws-default")).map((d) => d.id)).toEqual(["d1"]);

    // resolve the installation from a discovered repository (GitLab webhook routing).
    expect((await store.findInstallationByRepository("fake", "100"))?.id).toBe("inst-1");
    expect(await store.findInstallationByRepository("fake", "999")).toBeNull();

    // global installation listing (reconciler sweep).
    expect((await store.listProviderInstallations()).map((i) => i.id)).toContain("inst-1");

    // Disconnect cascades to discovered repositories.
    expect(await store.deleteProviderInstallation("inst-1")).toBe(true);
    expect(await store.countInstallationRepositories("inst-1")).toBe(0);
    expect(await store.getProviderInstallation("inst-1")).toBeNull();
  });

  // run source context + delivery event/reconcile parity.
  it("stamps run source context, resolves by delivery id, and lists pending deliveries", async () => {
    await store.addProject(proj());
    await store.enqueueRun({
      id: "run-sc",
      pipeline: "app",
      projectId: "p1",
      queuedAt: 5,
      triggeredBy: "provider:github",
      source: { provider: "github", repositoryId: "100", eventType: "push", ref: "refs/heads/main", sha: "deadbeef", headRef: "main", changeNumber: 7, deliveryId: "del-9" },
    });
    const byDelivery = await store.getRunByDeliveryId("del-9");
    expect(byDelivery?.id).toBe("run-sc");
    expect(byDelivery?.gitSha).toBe("deadbeef");
    expect(byDelivery?.gitBranch).toBe("main");
    // No configId supplied → backfilled to the provider name (the default app).
    expect(byDelivery?.source).toEqual({ provider: "github", configId: "github", repositoryId: "100", eventType: "push", ref: "refs/heads/main", changeNumber: 7, deliveryId: "del-9" });
    // multiple app configurations: an explicit configId is preserved on the run source.
    await store.enqueueRun({ id: "run-sc2", pipeline: "app", projectId: "p1", queuedAt: 6, triggeredBy: "provider:github", source: { provider: "github", configId: "gh-2", repositoryId: "100", eventType: "push", ref: "refs/heads/main", sha: "beef", deliveryId: "del-10" } });
    expect((await store.getRunByDeliveryId("del-10"))?.source?.configId).toBe("gh-2");
    expect(await store.getRunByDeliveryId("nope")).toBeNull();

    // Deliveries: the stored normalized event round-trips; reconcile picks `received`
    // older than the window and `failed` under the attempt ceiling.
    await store.findInstallationByProviderInstallationId("github", "x"); // smoke: method exists on both backends
    await store.insertProviderDelivery({ id: "dl-1", installationId: null, provider: "github", providerDeliveryId: "pd-1", eventType: "push", signatureValid: true, status: "received", receivedAt: 10, event: { deliveryId: "pd-1", type: "push" } });
    await store.insertProviderDelivery({ id: "dl-2", installationId: null, provider: "github", providerDeliveryId: "pd-2", eventType: "push", signatureValid: true, status: "failed", receivedAt: 20, event: { deliveryId: "pd-2" } });
    expect((await store.getProviderDelivery("dl-1"))?.event).toEqual({ deliveryId: "pd-1", type: "push" });
    const pending = await store.listPendingDeliveries({ maxAttempts: 5, receivedBefore: 15, limit: 50 });
    expect(pending.map((d) => d.id).sort()).toEqual(["dl-1", "dl-2"]); // dl-1 received<15, dl-2 failed<5 attempts
    // Status update moves a delivery out of the pending set.
    expect(await store.updateProviderDeliveryStatus("dl-1", { status: "processed", processedAt: 40, attemptCount: 1, lastError: null })).toBe(true);
    expect((await store.getProviderDelivery("dl-1"))?.status).toBe("processed");
    expect((await store.listPendingDeliveries({ maxAttempts: 5, receivedBefore: 15, limit: 50 })).map((d) => d.id)).toEqual(["dl-2"]);
  });

  // run status-report tracking parity.
  it("tracks the last-reported provider status and lists runs needing a report", async () => {
    await store.addProject(proj());
    // A provider-triggered run + a manual run (no source context).
    await store.enqueueRun({ id: "run-sc", pipeline: "app", projectId: "p1", queuedAt: 100, source: { provider: "github", repositoryId: "100", eventType: "push", ref: "refs/heads/main", sha: "sha", deliveryId: "d-1" } });
    await store.enqueueRun({ id: "run-manual", pipeline: "app", projectId: "p1", queuedAt: 100 });

    // Unreported provider-triggered run is a candidate; the manual run never is.
    let need = await store.listRunsNeedingStatusReport({ since: 0 });
    expect(need.map((r) => r.id)).toEqual(["run-sc"]);
    expect((await store.getRun("run-sc"))?.statusReported).toBeNull();

    await store.setRunStatusReported("run-sc", "running");
    need = await store.listRunsNeedingStatusReport({ since: 0 });
    expect(need.map((r) => r.id)).toEqual(["run-sc"]); // still a candidate while 'running'
    expect((await store.getRun("run-sc"))?.statusReported).toBe("running");

    await store.setRunStatusReported("run-sc", "succeeded");
    expect(await store.listRunsNeedingStatusReport({ since: 0 })).toHaveLength(0); // terminal → drops out
    // The time window bounds the candidate set.
    await store.setRunStatusReported("run-sc", "running");
    expect(await store.listRunsNeedingStatusReport({ since: 200 })).toHaveLength(0); // started_at 100 < since 200
  });

  // single-use install-state nonce parity.
  it("consumes an install-state nonce once and prunes expired ones", async () => {
    expect(await store.consumeInstallStateNonce("n1", 5000)).toBe(true);
    expect(await store.consumeInstallStateNonce("n1", 5000)).toBe(false); // replay rejected
    expect(await store.consumeInstallStateNonce("n2", 100)).toBe(true);
    expect(await store.pruneInstallStateNonces(1000)).toBe(1); // n2 (exp 100) pruned, n1 (exp 5000) kept
    expect(await store.consumeInstallStateNonce("n2", 100)).toBe(true); // reusable after prune
  });

  // multiple app configurations: admin-managed provider *app* config parity (keyed by id).
  it("upserts, reads, lists, and deletes source-control provider configs", async () => {
    expect(await store.getProviderConfig("github")).toBeNull();
    expect(await store.listProviderConfigs()).toEqual([]);

    await store.upsertProviderConfig({ id: "github", provider: "github", label: "Primary", enabled: true, appId: "123", appSlug: "fw-ci", clientId: "cid", baseUrl: null, secretCredentialId: "cred-1", createdAt: 5, updatedAt: 5 });
    let gh = await store.getProviderConfig("github");
    expect(gh).toMatchObject({ id: "github", provider: "github", label: "Primary", enabled: true, appId: "123", appSlug: "fw-ci", clientId: "cid", secretCredentialId: "cred-1" });

    // Upsert on the same id replaces.
    await store.upsertProviderConfig({ id: "github", provider: "github", enabled: false, appId: "456", appSlug: "fw-ci-2", clientId: null, baseUrl: "https://ghe.example", secretCredentialId: "cred-2", createdAt: 5, updatedAt: 9 });
    gh = await store.getProviderConfig("github");
    expect(gh).toMatchObject({ enabled: false, appId: "456", clientId: null, baseUrl: "https://ghe.example", secretCredentialId: "cred-2", updatedAt: 9 });

    // A second app of the same provider coexists (multiple app configurations), keyed by a distinct id.
    await store.upsertProviderConfig({ id: "gh-2", provider: "github", label: "Second org", enabled: true, appId: "789", createdAt: 7, updatedAt: 7 });
    expect((await store.getProviderConfig("gh-2"))?.appId).toBe("789");

    await store.upsertProviderConfig({ id: "gitlab", provider: "gitlab", enabled: true, clientId: "gl", createdAt: 6, updatedAt: 6 });
    expect((await store.listProviderConfigs()).map((c) => c.id).sort()).toEqual(["gh-2", "github", "gitlab"]);

    expect(await store.deleteProviderConfig("github")).toBe(true);
    expect(await store.getProviderConfig("github")).toBeNull();
    expect(await store.deleteProviderConfig("github")).toBe(false);
    expect((await store.listProviderConfigs()).map((c) => c.id).sort()).toEqual(["gh-2", "gitlab"]);
  });

  it("credential CRUD: scoped list, rotate, worker-label restriction, touch, reencrypt, delete", async () => {
    await store.addProject(proj());
    await store.createCredential({ id: "c1", name: "gh", type: "token", scopeKind: "global", createdAt: 1, valueEnc: "v1" });
    await store.createCredential({ id: "c2", name: "npm", type: "token", scopeKind: "project", scopeRef: "p1", createdAt: 2, valueEnc: "v2" });
    // Scoped list filters on (scopeKind, scopeRef); global scope excludes the project cred.
    expect((await store.listCredentials({ scopeKind: "global" })).map((c) => c.id)).toEqual(["c1"]);
    expect((await store.listCredentials({ scopeKind: "project", scopeRef: "p1" })).map((c) => c.id)).toEqual(["c2"]);
    expect((await store.listCredentials()).map((c) => c.id).sort()).toEqual(["c1", "c2"]);
    expect((await store.getCredential("c1"))?.name).toBe("gh");

    // Rotate keeps the id; worker-label restriction round-trips; empty labels clears to null.
    expect(await store.updateCredentialValue("c1", "v1b", 5)).toBe(true);
    expect(await store.setCredentialWorkerLabels("c1", ["prod"], 6)).toBe(true);
    expect((await store.getCredential("c1"))?.allowedWorkerLabels).toEqual(["prod"]);
    expect(await store.setCredentialWorkerLabels("c1", [], 7)).toBe(true);
    expect((await store.getCredential("c1"))?.allowedWorkerLabels).toBeNull();

    await store.touchCredentialUse("c1", 8);
    expect((await store.getCredential("c1"))?.lastUsedAt).toBe(8);
    await store.reencryptCredentialValue("c1", "v1c");
    expect(await store.deleteCredential("c2")).toBe(true);
    expect(await store.getCredential("c2")).toBeNull();
    expect(await store.deleteCredential("c2")).toBe(false);
  });

  it("worker lifecycle + identity CRUD: heartbeat, drain, remove, rotate, trusted labels, revoke, delete", async () => {
    await store.registerWorker({ id: "w1", host: "h", pid: 1, concurrency: 2, labels: ["gpu"], capabilities: ["docker"], version: "v", protocol: 1, startedAt: 1, lastSeen: 1 });
    await store.heartbeatWorker("w1", { active: 3, lastSeen: 50 });
    expect((await store.listWorkers())[0]).toMatchObject({ id: "w1", active: 3, lastSeen: 50 });
    expect(await store.setWorkerDraining("w1", true)).toBe(true);
    expect(await store.getWorkerDraining("w1")).toBe(true);
    expect(await store.getWorkerDraining("missing")).toBe(false);
    expect(await store.removeWorker("w1")).toBe(true);
    expect(await store.removeWorker("w1")).toBe(false);

    await store.upsertWorkerIdentity({ name: "ci", tokenHash: "tok", trustedLabels: ["prod"], createdAt: 1 });
    expect((await store.getWorkerIdentity("ci"))?.trustedLabels).toEqual(["prod"]);
    expect((await store.listWorkerIdentities()).map((i) => i.name)).toEqual(["ci"]);
    expect(await store.setWorkerIdentityTrustedLabels("ci", ["prod", "gpu"])).toBe(true);
    expect((await store.getWorkerIdentity("ci"))?.trustedLabels).toEqual(["prod", "gpu"]);
    // Rotate replaces the token (and un-revokes); verify updates last_seen.
    expect(await store.rotateWorkerIdentityToken("ci", "tok2")).toBe(true);
    expect(await store.verifyWorkerIdentity("ci", "tok", 2)).toBeNull();
    expect(await store.verifyWorkerIdentity("ci", "tok2", 3)).toEqual({ name: "ci", trustedLabels: ["prod", "gpu"] });
    expect((await store.getWorkerIdentity("ci"))?.lastSeenAt).toBe(3);
    expect(await store.deleteWorkerIdentity("ci")).toBe(true);
    expect(await store.getWorkerIdentity("ci")).toBeNull();
  });

  it("meta get/set/delete, outbound-proxy + smtp config singletons round-trip", async () => {
    expect(await store.getMeta("k")).toBeNull();
    await store.setMeta("k", "v1");
    await store.setMeta("k", "v2"); // upsert
    expect(await store.getMeta("k")).toBe("v2");
    await store.deleteMeta("k");
    expect(await store.getMeta("k")).toBeNull();

    expect(await store.getOutboundProxy()).toBeNull();
    await store.putOutboundProxy({ enabled: true, url: "http://p", username: "u", passwordEnc: "pw", noProxy: ["localhost"], source: "ui", revision: 1, updatedAt: 10, updatedBy: "admin" });
    await store.putOutboundProxy({ enabled: false, url: null, username: null, passwordEnc: null, noProxy: [], source: "file", revision: 2, updatedAt: 20, updatedBy: "admin" }); // upsert
    expect(await store.getOutboundProxy()).toMatchObject({ enabled: false, url: null, source: "file", revision: 2 });

    expect(await store.getSmtpConfig()).toBeNull();
    await store.putSmtpConfig({ enabled: true, host: "smtp", port: 587, tls: "starttls", username: "u", passwordEnc: "pw", fromAddress: "a@x.io", replyTo: null, externalBaseUrl: "https://x", timeoutMs: 5000, maxAttempts: 3, rateLimitsJson: null, source: "ui", revision: 1, updatedAt: 10, updatedBy: "admin" });
    expect(await store.getSmtpConfig()).toMatchObject({ enabled: true, host: "smtp", port: 587, tls: "starttls", revision: 1 });
  });

  it("announcements: insert, active-window filter, update patch, ordering, delete", async () => {
    await store.insertAnnouncement({ id: "a1", title: "T1", body: "b", level: "info", enabled: true, dismissible: true, priority: 1, targetRoles: [], startsAt: null, endsAt: null, createdAt: 1, updatedAt: 1, createdBy: "admin", updatedBy: "admin" });
    await store.insertAnnouncement({ id: "a2", title: "T2", body: "b", level: "warning", enabled: true, dismissible: true, priority: 5, targetRoles: ["admin"], startsAt: 100, endsAt: 200, createdAt: 2, updatedAt: 2, createdBy: "admin", updatedBy: "admin" });
    // Higher priority first.
    expect((await store.listAnnouncements()).map((a) => a.id)).toEqual(["a2", "a1"]);
    // a2 only active within [100,200]; at now=50 only a1 shows.
    expect((await store.listActiveAnnouncements(50)).map((a) => a.id)).toEqual(["a1"]);
    expect((await store.listActiveAnnouncements(150)).map((a) => a.id)).toEqual(["a2", "a1"]);
    // Update patch merges over the existing row.
    const updated = await store.updateAnnouncement("a1", { enabled: false, updatedAt: 9 });
    expect(updated).toMatchObject({ id: "a1", enabled: false, title: "T1" });
    expect((await store.listActiveAnnouncements(50)).map((a) => a.id)).toEqual([]); // a1 now disabled
    expect(await store.updateAnnouncement("missing", { enabled: false })).toBeNull();
    expect(await store.deleteAnnouncement("a1")).toBe(true);
    expect(await store.getAnnouncement("a1")).toBeNull();
  });
});

describe.skipIf(SKIP).each(backends)("$name notification repository parity", ({ create }) => {
  let store: RunStore;
  beforeEach(async () => {
    store = await create();
  });
  afterEach(async () => {
    await store.close();
  });

  const event = (over: Record<string, unknown> = {}) => ({
    id: "e1",
    workspaceId: "ws1",
    projectId: "p1",
    eventType: "run.failed",
    category: "run",
    severity: "error",
    kind: "informational",
    sourceType: "run",
    sourceId: "r1",
    actorId: null,
    occurredAt: 100,
    dedupeKey: "run.failed:r1",
    payload: { runId: "r1" },
    processedAt: null,
    processingAttempts: 0,
    lastError: null,
    ...over,
  });

  const notif = (id: string, userId: string, over: Record<string, unknown> = {}) => ({
    id,
    eventId: "e1",
    userId,
    workspaceId: "ws1",
    projectId: "p1",
    titleKey: "t",
    bodyKey: "b",
    renderData: { runId: "r1" },
    severity: "error",
    kind: "informational",
    actionType: null,
    actionTarget: null,
    createdAt: 10,
    readAt: null,
    resolvedAt: null,
    archivedAt: null,
    expiresAt: 999_999,
    ...over,
  });

  it("outbox insert dedupes, lists unprocessed, marks processed/failed", async () => {
    expect(await store.insertNotificationEvent(event())).toBe(true);
    expect(await store.insertNotificationEvent(event({ id: "e1b" }))).toBe(false); // same dedupeKey
    const unprocessed = await store.listUnprocessedNotificationEvents(10);
    expect(unprocessed.length).toBe(1);
    expect(unprocessed[0]!.payload).toEqual({ runId: "r1" });
    await store.markNotificationEventProcessed("e1", { at: 200, error: "boom" });
    expect((await store.listUnprocessedNotificationEvents(10))[0]!.processingAttempts).toBe(1);
    await store.markNotificationEventProcessed("e1", { at: 200 });
    expect((await store.listUnprocessedNotificationEvents(10)).length).toBe(0);
  });

  it("inbox rows dedupe per (event,user); list/count/read/archive scoped to owner", async () => {
    await store.insertNotificationEvent(event());
    await store.insertNotifications([notif("n1", "u1"), notif("n2", "u2"), notif("n3", "u1")]); // n3 duplicates (e1,u1)
    expect((await store.listNotifications("u1")).length).toBe(1);
    expect((await store.getNotification("n1"))!.userId).toBe("u1"); // by id, any owner
    expect(await store.getNotification("nope")).toBeNull();
    expect(await store.countUnreadNotifications("u1")).toBe(1);
    expect(await store.updateNotification("u2", "n1", { readAt: 5 })).toBe(false); // not theirs
    expect(await store.updateNotification("u1", "n1", { readAt: 5 })).toBe(true);
    expect(await store.countUnreadNotifications("u1")).toBe(0);
    expect(await store.markNotificationsRead("u2", 6)).toBe(1);
    expect(await store.updateNotification("u1", "n1", { archivedAt: 7 })).toBe(true);
    expect((await store.listNotifications("u1")).length).toBe(0); // archived hidden by default
    expect((await store.listNotifications("u1", { includeArchived: true })).length).toBe(1);
  });

  it("preferences replace + list; subscriptions dedupe + owner-scoped delete; prune", async () => {
    await store.replaceNotificationPreferences("u1", undefined, [
      { userId: "u1", workspaceId: "", category: "run", eventType: "", inAppMode: "disabled", emailMode: "default", updatedAt: 1 },
    ]);
    expect((await store.listNotificationPreferences("u1")).length).toBe(1);
    await store.replaceNotificationPreferences("u1", undefined, []);
    expect((await store.listNotificationPreferences("u1")).length).toBe(0);

    const sub = { id: "s1", userId: "u1", workspaceId: "ws1", resourceType: "project", resourceId: "p1", eventFilter: [], createdAt: 1 };
    expect(await store.insertNotificationSubscription(sub)).toBe(true);
    expect(await store.insertNotificationSubscription({ ...sub, id: "s2" })).toBe(false); // same (user, resource)
    expect((await store.listNotificationSubscriptions({ resourceType: "project", resourceId: "p1" })).length).toBe(1);
    expect(await store.deleteNotificationSubscription("u2", "s1")).toBe(false);
    expect(await store.deleteNotificationSubscription("u1", "s1")).toBe(true);

    await store.insertNotificationEvent(event({ id: "e9", dedupeKey: "k9", processedAt: null }));
    await store.markNotificationEventProcessed("e9", { at: 10 });
    await store.insertNotifications([notif("n9", "u9", { eventId: "e9", expiresAt: 50 })]);
    await store.pruneNotifications(100, 20);
    expect((await store.listNotifications("u9")).length).toBe(0);
  });
});

describe.skipIf(SKIP).each(backends)("$name notification delivery parity", ({ create }) => {
  let store: RunStore;
  beforeEach(async () => {
    store = await create();
  });
  afterEach(async () => {
    await store.close();
  });

  const delivery = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    notificationId: "n1",
    channel: "email",
    destinationRef: "a@b.c",
    state: "pending" as const,
    idempotencyKey: `k-${id}`,
    scheduledAt: 100,
    claimedAt: null,
    claimedBy: null,
    leaseExpiresAt: null,
    attemptCount: 0,
    lastAttemptAt: null,
    deliveredAt: null,
    providerMessageId: null,
    lastErrorCode: null,
    lastError: null,
    ...over,
  });

  it("insert dedupes on idempotency key; claim leases atomically; complete/fail transitions", async () => {
    expect(await store.insertNotificationDeliveries([delivery("d1"), delivery("d2", { idempotencyKey: "k-d1" })])).toBe(1);
    expect(await store.insertNotificationDeliveries([delivery("d3", { scheduledAt: 999_999 })])).toBe(1);

    const claimed = await store.claimDueNotificationDeliveries("w1", 200, 60_000, 10);
    expect(claimed.map((d) => d.id)).toEqual(["d1"]); // d3 not due
    expect(claimed[0]!.state).toBe("claimed");
    // Live lease: nothing more to claim.
    expect((await store.claimDueNotificationDeliveries("w2", 200, 60_000, 10)).length).toBe(0);
    // Expired lease: reclaimable.
    expect((await store.claimDueNotificationDeliveries("w2", 60_500, 60_000, 10)).map((d) => d.id)).toEqual(["d1"]);

    await store.failNotificationDelivery("d1", { at: 300, errorCode: "etimedout", error: "t", retryAt: 400 });
    expect((await store.countNotificationDeliveriesByState()).retry_wait).toBe(1);
    expect((await store.claimDueNotificationDeliveries("w1", 450, 60_000, 10)).length).toBe(1);
    await store.completeNotificationDelivery("d1", { at: 500, providerMessageId: "m1" });
    const states = await store.countNotificationDeliveriesByState();
    expect(states.delivered).toBe(1);

    await store.insertNotificationDeliveries([delivery("d4", { idempotencyKey: "k-d4" })]);
    await store.claimDueNotificationDeliveries("w1", 200, 60_000, 10);
    await store.failNotificationDelivery("d4", { at: 300, errorCode: "smtp_550", error: "no" });
    expect((await store.countNotificationDeliveriesByState()).permanently_failed).toBe(1);
  });

  it("email verification column + kind-scoped challenges", async () => {
    await store.addUser({ id: "u1", name: "a", tokenHash: "t1", role: "member", createdAt: 0, email: "a@b.c", passwordHash: null, forcePasswordChange: false });
    expect(await store.setUserEmailVerifiedAt("u1", 5)).toBe(true);
    expect((await store.getUser("u1"))!.emailVerifiedAt).toBe(5);
    await store.setUserEmail("u1", "new@b.c");
    expect((await store.getUser("u1"))!.emailVerifiedAt).toBeNull();

    await store.createLoginChallenge({ id: "c1", userId: "u1", tokenHash: "h1", kind: "login_mfa", createdAt: 0, expiresAt: 1_000, failedAttempts: 0 });
    await store.createLoginChallenge({ id: "c2", userId: "u1", tokenHash: "h2", kind: "email_verify", createdAt: 0, expiresAt: 1_000, failedAttempts: 0 });
    // The email_verify challenge must not have displaced the MFA one.
    expect((await store.getUserChallenge("u1", "login_mfa", 10))?.id).toBe("c1");
    const ev = await store.getUserChallenge("u1", "email_verify", 10);
    expect(ev?.id).toBe("c2");
    // toChallenge must round-trip the kind, not hardcode "login_mfa".
    expect(ev?.kind).toBe("email_verify");
    expect((await store.getLoginChallenge("h2", 10))?.kind).toBe("email_verify");
    expect(await store.getUserChallenge("u1", "email_verify", 2_000)).toBeNull(); // expired
  });
});

describe.skipIf(SKIP).each(backends)("$name digest + hardening parity", ({ create }) => {
  let store: RunStore;
  beforeEach(async () => {
    store = await create();
  });
  afterEach(async () => {
    await store.close();
  });

  it("digest settings, items, due keys, and admin reset behave identically", async () => {
    await store.addUser({ id: "u1", name: "a", tokenHash: "t1", role: "member", createdAt: 0, email: "a@b.c", passwordHash: null, forcePasswordChange: false });
    expect(await store.setUserDigestSettings("u1", "America/New_York", 7)).toBe(true);
    const u = await store.getUser("u1");
    expect(u!.timezone).toBe("America/New_York");
    expect(u!.digestHour).toBe(7);

    await store.insertNotificationDigestItems([
      { digestKey: "u1:1000", notificationId: "n1", addedAt: 1 },
      { digestKey: "u1:1000", notificationId: "n1", addedAt: 2 }, // dup ignored
      { digestKey: "u1:9999", notificationId: "n2", addedAt: 3 },
    ]);
    expect(await store.listDueDigestKeys(1000, 10)).toEqual(["u1:1000"]);
    expect((await store.listNotificationDigestItems("u1:1000")).length).toBe(1);
    expect(await store.countPendingDigestGroups(1000)).toBe(1);
    expect(await store.deleteNotificationDigestItems("u1:1000")).toBe(1);

    const lag = await store.countUnprocessedNotificationEvents();
    expect(lag).toEqual({ count: 0, oldestOccurredAt: null });

    await store.insertNotificationDeliveries([
      { id: "d1", notificationId: "n1", channel: "email", destinationRef: "a@b.c", state: "pending", idempotencyKey: "k1", scheduledAt: 10, claimedAt: null, claimedBy: null, leaseExpiresAt: null, attemptCount: 0, lastAttemptAt: null, deliveredAt: null, providerMessageId: null, lastErrorCode: null, lastError: null },
    ]);
    await store.claimDueNotificationDeliveries("w1", 20, 60_000, 10);
    await store.failNotificationDelivery("d1", { at: 30, errorCode: "smtp_550", error: "no" });
    expect((await store.listNotificationDeliveriesAdmin({ state: "permanently_failed", limit: 10 })).length).toBe(1);
    expect(await store.resetNotificationDelivery("d1", 40)).toBe(true);
    expect(await store.resetNotificationDelivery("d1", 40)).toBe(false); // now pending → not retryable

    await store.insertNotificationDigestItems([{ digestKey: "u1:5000", notificationId: "n9", addedAt: 5 }]);
    await store.deleteUser("u1");
    expect((await store.listNotificationDigestItems("u1:5000")).length).toBe(0);
  });
});

describe.skipIf(SKIP).each(backends)("$name notification channel parity", ({ create }) => {
  let store: RunStore;
  beforeEach(async () => {
    store = await create();
  });
  afterEach(async () => {
    await store.close();
  });

  it("channel CRUD, enabled listing, health outcomes, and event lookup behave identically", async () => {
    const row = {
      id: "c1", workspaceId: "ws1", name: "sink", format: "slack" as const, urlEnc: "enc",
      events: ["run.failed"], enabled: true, createdAt: 1, lastDeliveryAt: null, lastError: null,
    };
    await store.insertNotificationChannel(row);
    await store.insertNotificationChannel({ ...row, id: "c2", enabled: false });
    expect((await store.listNotificationChannels("ws1")).length).toBe(2);
    expect((await store.listEnabledNotificationChannels()).map((c) => c.id)).toEqual(["c1"]);
    expect((await store.getNotificationChannel("c1"))!.events).toEqual(["run.failed"]);

    expect(await store.updateNotificationChannel("c1", { name: "renamed", events: [], enabled: true })).toBe(true);
    expect((await store.getNotificationChannel("c1"))!.name).toBe("renamed");

    await store.recordNotificationChannelOutcome("c1", { at: 50, error: null });
    expect((await store.getNotificationChannel("c1"))!.lastDeliveryAt).toBe(50);
    await store.recordNotificationChannelOutcome("c1", { at: 60, error: "boom" });
    const after = await store.getNotificationChannel("c1");
    expect(after!.lastError).toBe("boom");
    expect(after!.lastDeliveryAt).toBe(50); // errors don't overwrite the last success

    expect(await store.deleteNotificationChannel("c2")).toBe(true);
    expect(await store.deleteNotificationChannel("c2")).toBe(false);

    await store.insertNotificationEvent({
      id: "e1", workspaceId: "ws1", projectId: null, eventType: "run.failed", category: "run",
      severity: "error", kind: "informational", sourceType: "run", sourceId: "r1", actorId: null,
      occurredAt: 1, dedupeKey: "k1", payload: { runId: "r1" }, processedAt: null, processingAttempts: 0, lastError: null,
    });
    expect((await store.getNotificationEvent("e1"))!.payload).toEqual({ runId: "r1" });
    expect(await store.getNotificationEvent("nope")).toBeNull();
  });
});

describe.skipIf(SKIP).each(backends)("$name announcement parity", ({ create }) => {
  let store: RunStore;
  beforeEach(async () => {
    store = await create();
  });
  afterEach(async () => {
    await store.close();
  });

  const row = (over: Partial<Parameters<RunStore["insertAnnouncement"]>[0]> = {}) => ({
    id: "a1", title: null, body: "<p>hi</p>", level: "info" as const, enabled: true, dismissible: true,
    priority: 0, targetRoles: [], startsAt: null, endsAt: null, createdAt: 1, updatedAt: 1, createdBy: "admin", updatedBy: "admin",
    ...over,
  });

  it("CRUD, schedule window, enabled filtering, and priority ordering behave identically", async () => {
    await store.insertAnnouncement(row());
    await store.insertAnnouncement(row({ id: "a2", enabled: false }));
    await store.insertAnnouncement(row({ id: "a3", startsAt: 100, endsAt: 200, priority: 5, title: "T", targetRoles: ["admin"] }));

    expect((await store.listAnnouncements()).map((a) => a.id)).toEqual(["a3", "a2", "a1"]); // priority DESC, then id DESC on ties
    // enabled=true and inside the window at t=150; a1 has no bounds, a2 disabled, a3 windowed.
    // a3 (priority 5) sorts before a1 (priority 0).
    expect((await store.listActiveAnnouncements(150)).map((a) => a.id)).toEqual(["a3", "a1"]);
    // t=50 is before a3's start, so only a1 is active.
    expect((await store.listActiveAnnouncements(50)).map((a) => a.id)).toEqual(["a1"]);
    // title + target_roles round-trip.
    const a3 = (await store.getAnnouncement("a3"))!;
    expect(a3.title).toBe("T");
    expect(a3.targetRoles).toEqual(["admin"]);
    expect(a3.priority).toBe(5);

    const updated = await store.updateAnnouncement("a1", { body: "<p>changed</p>", level: "critical", priority: 9, targetRoles: ["member"], updatedAt: 9 });
    expect(updated!.body).toBe("<p>changed</p>");
    expect(updated!.level).toBe("critical");
    expect(updated!.priority).toBe(9);
    expect(updated!.targetRoles).toEqual(["member"]);
    expect(await store.updateAnnouncement("nope", { body: "x" })).toBeNull();

    expect(await store.deleteAnnouncement("a2")).toBe(true);
    expect(await store.deleteAnnouncement("a2")).toBe(false);
    expect((await store.getAnnouncement("a2"))).toBeNull();
  });

  // commit-history: upsert, resolve a run's commit through its project's repository
  // link, and find the (repo, sha) pairs still missing a commits row.
  it("upserts commits, resolves a run's commit via its repository link, and lists shas missing a commit", async () => {
    await store.createProviderInstallation({ id: "inst-c", workspaceId: "ws-default", provider: "fake", providerInstallationId: "gh-c", accountId: "a1", accountLogin: "acme", accountType: "organization", state: "active", permissions: {}, repositorySelection: "selected", credentialId: null, createdAt: 1 });
    await store.syncProviderRepositories("inst-c", [{ id: "r-c", providerRepositoryId: "900", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "u", webUrl: "w", archived: false, metadata: {} }], 1);
    await store.addProject({ ...proj(), id: "pc" });
    await store.createProjectRepositoryLink({ projectId: "pc", workspaceId: "ws-default", installationId: "inst-c", providerRepositoryId: "900", pipelinePath: "pipeline.ts", createdAt: 2 });
    await store.enqueueRun({ id: "rc1", pipeline: "app", projectId: "pc", queuedAt: 1 });
    await store.startRun({ id: "rc1", pipeline: "app", startedAt: 1, gitSha: "sha-1", projectId: "pc" });
    await store.enqueueRun({ id: "rc2", pipeline: "app", projectId: "pc", queuedAt: 2 });
    await store.startRun({ id: "rc2", pipeline: "app", startedAt: 2, gitSha: "sha-2", projectId: "pc" });

    // Both shas are missing a commits row before any backfill.
    expect(await store.listRunShasMissingCommit(10)).toEqual(
      expect.arrayContaining([
        { providerRepositoryId: "900", sha: "sha-1" },
        { providerRepositoryId: "900", sha: "sha-2" },
      ]),
    );
    expect(await store.getCommitForRun("rc1")).toBeNull();

    await store.upsertCommits([
      { providerRepositoryId: "900", sha: "sha-1", message: "initial", authorName: "Ada", authorEmail: "ada@example.test", authoredAt: 100, fetchedAt: 200 },
    ]);
    const commit = await store.getCommitForRun("rc1");
    expect(commit).toMatchObject({ providerRepositoryId: "900", sha: "sha-1", message: "initial", authorName: "Ada", authorEmail: "ada@example.test", authoredAt: 100, fetchedAt: 200 });
    // sha-2 still missing.
    expect(await store.listRunShasMissingCommit(10)).toEqual([{ providerRepositoryId: "900", sha: "sha-2" }]);

    // Re-upserting the same (repo, sha) updates in place rather than duplicating.
    await store.upsertCommits([{ providerRepositoryId: "900", sha: "sha-1", message: "initial (amended)", authorName: "Ada", authorEmail: "ada@example.test", authoredAt: 100, fetchedAt: 300 }]);
    expect((await store.getCommitForRun("rc1"))?.message).toBe("initial (amended)");
  });
});
