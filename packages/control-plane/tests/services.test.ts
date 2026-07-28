import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildExecutionPlan, pipeline, stage, sh } from "@flowwright/core";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createRunQueue } from "../src/queue.js";
import * as svc from "../src/services/index.js";
import type { Principal } from "../src/auth.js";

let dir: string;
let store: RunStore;
const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };

function ctx(over: Partial<svc.ServiceContext> = {}): svc.ServiceContext {
  let n = 0;
  return {
    store,
    logsRoot: join(dir, "runs"),
    env: {},
    genId: () => `r${++n}`,
    now: () => 1000,
    ...over,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-svc-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("createProject", () => {
  it("validates shape + cron and persists", async () => {
    const r = await svc.createProject(ctx(), {
      name: "app",
      repo: "https://x/y.git",
      schedule: "*/5 * * * *",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toMatchObject({
        name: "app",
        repo: "https://x/y.git",
        schedule: "*/5 * * * *",
        createdAt: 1000,
      });
      expect((await store.getProject(r.value.id))?.name).toBe("app");
    }
  });
  it("rejects bad input without touching the store", async () => {
    expect(await svc.createProject(ctx(), { name: "x" })).toMatchObject({
      ok: false,
      error: { kind: "invalid" },
    });
    const cron = await svc.createProject(ctx(), {
      name: "x",
      repo: "r",
      schedule: "nope",
    });
    expect(cron).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(await store.listProjects()).toEqual([]);
  });

  it("persists scheduling fields (priority, maxConcurrency, preferredLabels)", async () => {
    const r = await svc.createProject(ctx(), {
      name: "app",
      repo: "r",
      priority: 5,
      maxConcurrency: 2,
      worker: { preferredLabels: ["gpu"] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      priority: 5,
      maxConcurrency: 2,
      preferredLabels: ["gpu"],
    });
    expect(await store.getProject(r.value.id)).toMatchObject({
      priority: 5,
      maxConcurrency: 2,
      preferredLabels: ["gpu"],
    });
  });

  it("defaults scheduling fields (priority 0, unlimited concurrency, no affinity)", async () => {
    const r = await svc.createProject(ctx(), { name: "plain", repo: "r" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      priority: 0,
      maxConcurrency: null,
      preferredLabels: [],
    });
  });
});

describe("project maintenance (edit/archive/delete)", () => {
  it("updates editable fields, validating cron", async () => {
    const created = await svc.createProject(ctx(), { name: "a", repo: "r" });
    const id = created.ok ? created.value.id : "";

    const upd = await svc.updateProject(ctx(), id, {
      name: "b",
      repo: "r2",
      branch: "main",
      schedule: "0 9 * * *",
    });
    expect(upd.ok && upd.value).toMatchObject({
      name: "b",
      repo: "r2",
      branch: "main",
      schedule: "0 9 * * *",
    });
    expect(await store.getProject(id)).toMatchObject({ name: "b", repo: "r2" });

    expect(
      await svc.updateProject(ctx(), id, {
        name: "b",
        repo: "r",
        schedule: "bad",
      })
    ).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(
      await svc.updateProject(ctx(), "missing", { name: "x", repo: "y" })
    ).toMatchObject({ ok: false, error: { kind: "not_found" } });
  });

  it("archives/unarchives and deletes", async () => {
    const created = await svc.createProject(
      ctx({ secretKey: randomBytes(32) }),
      { name: "a", repo: "r" }
    );
    const id = created.ok ? created.value.id : "";

    expect(await svc.setProjectArchived(ctx(), id, true)).toMatchObject({
      ok: true,
      value: { archived: true },
    });
    expect((await store.getProject(id))?.archived).toBe(true);
    expect(await svc.setProjectArchived(ctx(), id, false)).toMatchObject({
      ok: true,
    });
    expect(await svc.setProjectArchived(ctx(), "missing", true)).toMatchObject({
      ok: false,
      error: { kind: "not_found" },
    });

    expect(await svc.deleteProject(ctx(), id)).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
    expect(await store.getProject(id)).toBeNull();
  });
});

describe("getProjectDetail / queueStats", () => {
  it("returns detail or not_found", async () => {
    await store.addProject({
      id: "p1",
      workspaceId: "ws-default",
      slug: "p",
      name: "a",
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
    });
    expect(await svc.getProjectDetail(ctx(), "p1", admin)).toMatchObject({
      ok: true,
      value: { project: { id: "p1" }, runs: [] },
    });
    expect(await svc.getProjectDetail(ctx(), "missing", admin)).toMatchObject({
      ok: false,
      error: { kind: "not_found" },
    });
  });
  it("reports queue stats (zeros without a queue)", async () => {
    expect(await svc.queueStats(ctx())).toMatchObject({
      queued: 0,
      running: 0,
      concurrency: 0,
    });
  });
});

describe("cancelRun", () => {
  it("cancels a queued run and 404s an unknown one", async () => {
    await store.enqueueRun({
      id: "q",
      pipeline: "p",
      projectId: "p1",
      queuedAt: 1,
    });
    expect(await svc.cancelRun(ctx(), "q")).toMatchObject({
      ok: true,
      value: { outcome: "cancelled" },
    });
    expect(await svc.cancelRun(ctx(), "nope")).toMatchObject({
      ok: false,
      error: { kind: "not_found", code: "runs.notFound" },
    });
  });
});

describe("archived projects", () => {
  it("refuses to start a run for an archived project, on every trigger path", async () => {
    const queue = createRunQueue({ store, logsRoot: join(dir, "runs"), concurrency: 0 });
    const c = ctx({ queue });
    await store.addProject({
      id: "p-arch", workspaceId: "ws-default", slug: "arch", name: "arch", repo: ".", branch: null,
      file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0,
      requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [],
    });
    await store.startRun({ id: "old", pipeline: "arch", startedAt: 1, projectId: "p-arch" });
    await store.finishRun("old", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });

    // While active, both paths work.
    expect((await svc.retryRun(c, "old", "t")).ok).toBe(true);
    expect((await svc.validateProject(c, "p-arch")).ok).toBe(true);

    await store.setProjectArchived("p-arch", true);

    // Archiving is advertised as stopping a project; before this it only stopped
    // the scheduler, and every manual path still ran.
    expect(await svc.retryRun(c, "old", "t")).toMatchObject({ ok: false, error: { kind: "conflict", code: "runs.projectArchived" } });
    expect(await svc.validateProject(c, "p-arch")).toMatchObject({ ok: false, error: { kind: "conflict", code: "runs.projectArchived" } });
  });
});

describe("retryRun", () => {
  it("re-enqueues a terminal project run, conflicts on a non-project run, 404s unknown", async () => {
    const queue = createRunQueue({
      store,
      logsRoot: join(dir, "runs"),
      concurrency: 0,
    }); // enqueue-only
    const c = ctx({ queue });
    await store.addProject({
      id: "p1",
      workspaceId: "ws-default",
      slug: "p",
      name: "a",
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
    });
    await store.startRun({
      id: "old",
      pipeline: "a",
      startedAt: 1,
      projectId: "p1",
    });
    await store.finishRun("old", {
      status: "success",
      exitCode: 0,
      finishedAt: 2,
      durationMs: 1,
    });

    const r = await svc.retryRun(c, "old", "retry:bob");
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(await store.getRun(r.value.runId)).toMatchObject({
        projectId: "p1",
        triggeredBy: "retry:bob",
        status: "queued",
      });

    await store.startRun({ id: "noproj", pipeline: "p", startedAt: 1 });
    await store.finishRun("noproj", {
      status: "success",
      exitCode: 0,
      finishedAt: 2,
      durationMs: 1,
    });
    expect(await svc.retryRun(c, "noproj", "x")).toMatchObject({
      ok: false,
      error: { kind: "conflict", code: "runs.onlyProjectRunsRetry" },
    });
    expect(await svc.retryRun(c, "missing", "x")).toMatchObject({
      ok: false,
      error: { kind: "not_found", code: "runs.notFound" },
    });
  });
});

describe("validatePlan / replayRun", () => {
  it("validates and policy-gates a plan", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "p",
        stages: [
          stage("Run", async () => void (await sh.raw("curl http://evil"))),
        ],
      })
    );
    expect(await svc.validatePlan(ctx(), plan)).toMatchObject({ ok: true });
    expect(await svc.validatePlan(ctx(), { nope: true })).toMatchObject({
      ok: false,
      error: { kind: "invalid", code: "runs.invalidPlan" },
    });
    expect(
      await svc.validatePlan(
        ctx({ policy: { forbidCommands: ["curl"] } }),
        plan
      )
    ).toMatchObject({
      ok: false,
      error: { kind: "forbidden", code: "runs.policyViolation" },
    });
  });

  it("replays a stored plan and conflicts when none is stored", async () => {
    expect(await svc.replayRun(ctx(), "missing", "replay:me")).toMatchObject({
      ok: false,
      error: { kind: "not_found", code: "runs.notFound" },
    });
    await store.startRun({ id: "x", pipeline: "unstored", startedAt: 1 });
    expect(await svc.replayRun(ctx(), "x", "replay:me")).toMatchObject({
      ok: false,
      error: { kind: "conflict", code: "runs.noStoredPlan" },
    });
    await store.startRun({ id: "up", pipeline: "stored", startedAt: 1 });
    await store.saveRunPlan(
      "up",
      JSON.stringify({ version: 1, name: "stored", stages: [] })
    );
    const r = await svc.replayRun(ctx(), "up", "replay:me");
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(await store.getRun(r.value.runId)).toMatchObject({
        pipeline: "stored",
        triggeredBy: "replay:me",
      });
  });
});

describe("audit", () => {
  it("records who did what on each mutation", async () => {
    const c = ctx({ secretKey: randomBytes(32), actor: "alice" });
    const created = await svc.createProject(c, { name: "a", repo: "r" });
    const id = created.ok ? created.value.id : "";
    await svc.setProjectArchived(c, id, true);
    await svc.cancelRun(c, "missing"); // failed mutation → no audit

    const log = await svc.listAudit(ctx());
    expect(log.map((a) => a.action)).toEqual([
      "project.archive",
      "project.create",
    ]);
    expect(log.every((a) => a.actor === "alice")).toBe(true);
    expect(log.every((a) => a.workspaceId === "ws-default")).toBe(true);
  });

  it("bounds and pages the log: clamps limit to the max and walks back by seq cursor", async () => {
    // Seed more records than the page size by toggling a project's archive flag.
    const c = ctx();
    const created = await svc.createProject(c, { name: "p", repo: "r" });
    const id = (created as { value: { id: string } }).value.id;
    for (let i = 0; i < 10; i++)
      await svc.setProjectArchived(c, id, i % 2 === 0);

    // A pathological limit is clamped to AUDIT_MAX_LIMIT, never unbounded.
    const huge = await svc.listAudit(c, { limit: 10_000 });
    expect(huge.length).toBeLessThanOrEqual(svc.AUDIT_MAX_LIMIT);

    // First page (newest first), then page back with the last seq as the cursor.
    const page1 = await svc.listAudit(c, { limit: 3 });
    expect(page1).toHaveLength(3);
    const cursor = page1[page1.length - 1]!.seq;
    const page2 = await svc.listAudit(c, { limit: 3, before: cursor });
    expect(page2).toHaveLength(3);
    // Strictly older, no overlap.
    expect(Math.max(...page2.map((a) => a.seq))).toBeLessThan(cursor);
  });
});

describe("workers", () => {
  it("derives health (online/stale/draining) and drains/removes", async () => {
    await store.registerWorker({
      id: "w1",
      host: "h",
      pid: 1,
      concurrency: 1,
      labels: ["gpu"],
      capabilities: [],
      version: "v",
      protocol: 1,
      startedAt: 1,
      lastSeen: 1,
    });
    await store.heartbeatWorker("w1", { active: 0, lastSeen: 10_000 });

    expect(await svc.listWorkers(ctx({ now: () => 12_000 }))).toMatchObject([
      { id: "w1", labels: ["gpu"], protocol: 1, status: "online" },
    ]);
    expect(
      (await svc.listWorkers(ctx({ now: () => 99_999 })))[0]
    ).toMatchObject({ status: "stale" }); // >15s since heartbeat
    expect(JSON.stringify(await svc.listWorkers(ctx()))).not.toContain(
      "draining"
    ); // status only, no raw flag

    await store.setWorkerDraining("w1", true);
    expect(
      (await svc.listWorkers(ctx({ now: () => 12_000 })))[0]
    ).toMatchObject({ status: "draining" });

    expect(await svc.setWorkerDraining(ctx(), "missing", true)).toMatchObject({
      ok: false,
      error: { kind: "not_found" },
    });
    expect(await svc.removeWorker(ctx(), "w1")).toMatchObject({
      ok: true,
      value: { removed: true },
    });
  });

  it("flags a worker speaking an incompatible protocol", async () => {
    // A fresh worker is fully healthy, but its protocol (999) is not the one
    // this server speaks — incompatibility overrides health.
    await store.registerWorker({
      id: "w9",
      host: "h",
      pid: 1,
      concurrency: 1,
      labels: [],
      capabilities: [],
      version: "v",
      protocol: 999,
      startedAt: 1,
      lastSeen: 1,
    });
    expect((await svc.listWorkers(ctx({ now: () => 1 })))[0]).toMatchObject({
      id: "w9",
      protocol: 999,
      status: "incompatible",
    });
  });
});

describe("searchRuns (dashboard command palette)", () => {
  it("matches by pipeline/branch/id, trims, and caps the limit", async () => {
    await store.startRun({
      id: "a3f8",
      pipeline: "api-gateway",
      startedAt: 30,
      gitBranch: "feat/auth",
    });
    await store.startRun({
      id: "a3f9",
      pipeline: "web-app",
      startedAt: 20,
      gitBranch: "main",
    });

    expect((await svc.searchRuns(ctx(), admin, "  ")).runs).toEqual([]); // empty/whitespace → nothing
    expect(
      (await svc.searchRuns(ctx(), admin, "gateway")).runs.map((r) => r.id)
    ).toEqual(["a3f8"]);
    expect(
      (await svc.searchRuns(ctx(), admin, "a3f")).runs.map((r) => r.id)
    ).toEqual(["a3f8", "a3f9"]);
    expect((await svc.searchRuns(ctx(), admin, "a3f", 999)).runs.length).toBe(
      2
    ); // limit clamped, still returns all matches
  });
});

describe("metricsSummary (dashboard)", () => {
  it("derives success rate, durations, and 24h throughput over the windows", async () => {
    const nowMs = 10 * 24 * 60 * 60 * 1000; // fixed clock
    const c = ctx({ now: () => nowMs });
    const mk = async (
      id: string,
      status: string,
      startedAt: number,
      durationMs: number
    ): Promise<void> => {
      await store.startRun({ id, pipeline: "p", startedAt });
      await store.finishRun(id, {
        status,
        exitCode: status === "success" ? 0 : 1,
        finishedAt: startedAt + durationMs,
        durationMs,
      });
    };
    await mk("s1", "success", nowMs - 1000, 10_000);
    await mk("s2", "success", nowMs - 2000, 20_000);
    await mk("s3", "success", nowMs - 3000, 30_000);
    await mk("f1", "failed", nowMs - 4000, 40_000);
    await mk("old", "success", nowMs - 8 * 24 * 60 * 60 * 1000, 99_000); // outside 7d window

    const m = await svc.metricsSummary(c, admin);
    expect(m.windowDays).toBe(7);
    expect(m.total).toBe(4); // 'old' excluded
    expect(m.successRate).toBe(75); // 3/4 decided
    expect(m.avgDurationMs).toBe(25_000);
    expect(m.runs24h).toBe(4); // all four recent ones within 24h

    // Daily buckets: dense 14-day series ending today (UTC day 10), zero-filled.
    const DAY = 24 * 60 * 60 * 1000;
    const daily = m.daily!;
    expect(daily.length).toBe(14);
    expect(daily[13]).toEqual({ dayStartMs: 10 * DAY, total: 0, success: 0, failed: 0 }); // today, nothing yet
    expect(daily[12]).toEqual({ dayStartMs: 9 * DAY, total: 4, success: 3, failed: 1 }); // the four recent runs
    expect(daily[5]).toEqual({ dayStartMs: 2 * DAY, total: 1, success: 1, failed: 0 }); // the 'old' run
    expect(daily[0]).toEqual({ dayStartMs: -3 * DAY, total: 0, success: 0, failed: 0 });

    // A clock far past every run → the 7d/24h windows are empty.
    const empty = await svc.metricsSummary(
      ctx({ now: () => nowMs + 8 * 24 * 60 * 60 * 1000 }),
      admin
    );
    expect(empty.successRate).toBeNull();
    expect(empty.runs24h).toBe(0);
    expect(empty.total).toBe(0);
  });
});

describe("project config revision history", () => {
  it("snapshots on create + update, and restores as a new revision", async () => {
    const c = ctx();
    const created = await svc.createProject(c, { name: "a", repo: "r1" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = created.value.id;

    // create records the first revision
    let versions = await svc.listProjectConfigVersions(c, id);
    expect(versions.ok && versions.value.length).toBe(1);

    // update records a second
    await svc.updateProject(c, id, { name: "b", repo: "r2" });
    versions = await svc.listProjectConfigVersions(c, id);
    expect(versions.ok).toBe(true);
    if (!versions.ok) return;
    expect(versions.value.length).toBe(2);
    // newest-first; the oldest snapshot is the create (name a / repo r1)
    const oldest = versions.value[versions.value.length - 1]!;
    expect(oldest.config).toMatchObject({ name: "a", repo: "r1" });

    // restore the oldest → a NEW (third) revision + the live project reverts
    const restored = await svc.restoreProjectConfigVersion(c, id, oldest.seq);
    expect(restored.ok).toBe(true);
    versions = await svc.listProjectConfigVersions(c, id);
    expect(versions.ok && versions.value.length).toBe(3);
    expect(await store.getProject(id)).toMatchObject({ name: "a", repo: "r1" });
  });

  it("404s history + restore for an unknown project or version", async () => {
    const c = ctx();
    expect(await svc.listProjectConfigVersions(c, "missing")).toMatchObject({ ok: false, error: { kind: "not_found" } });
    const created = await svc.createProject(c, { name: "a", repo: "r" });
    if (!created.ok) return;
    expect(await svc.restoreProjectConfigVersion(c, created.value.id, 999999)).toMatchObject({ ok: false, error: { kind: "not_found" } });
  });
});
