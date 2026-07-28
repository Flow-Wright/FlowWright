import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type GcRunInfo, type RunStore } from "@flowwright/runtime";
import { StorageUsageDtoSchema, GcReportDtoSchema } from "@flowwright/api-contract";
import { hasRetentionPolicy, parseRetentionPolicy, planGc, runGc } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

function info(over: Partial<GcRunInfo>): GcRunInfo {
  return { id: "r", projectId: "p1", workspaceId: null, status: "success", startedAt: 0, finishedAt: 100, artifactBytes: 0, ...over };
}

describe("planGc", () => {
  it("does nothing with an empty policy (deletion is opt-in)", async () => {
    const inv = [info({ id: "a" }), info({ id: "b" })];
    expect(planGc(inv, {}, 1000).runIds).toEqual([]);
  });

  it("applies per-workspace retention with instance<workspace precedence", async () => {
    const now = 10_000;
    const inv = [
      info({ id: "wsA-old", workspaceId: "wsA", finishedAt: now - 5_000 }), // older than wsA's 3s window → prune
      info({ id: "wsA-new", workspaceId: "wsA", finishedAt: now - 1_000 }), // within wsA's window → keep
      info({ id: "wsB-old", workspaceId: "wsB", finishedAt: now - 5_000 }), // wsB has no override + no instance policy → keep
      info({ id: "none-old", workspaceId: null, finishedAt: now - 5_000 }), // no workspace, no instance policy → keep
    ];
    const wsRetention = new Map([["wsA", 3_000]]); // wsA: 3s window
    const plan = planGc(inv, {}, now, wsRetention);
    expect(plan.runIds).toEqual(["wsA-old"]);
  });

  it("a workspace retention overrides a more lenient instance maxAge", async () => {
    const now = 10_000;
    const inv = [
      info({ id: "wsA", workspaceId: "wsA", finishedAt: now - 4_000 }), // wsA window 3s → prune (instance 8s would keep)
      info({ id: "wsDefault", workspaceId: "wsB", finishedAt: now - 4_000 }), // no override → instance 8s → keep
    ];
    const plan = planGc(inv, { maxAgeMs: 8_000 }, now, new Map([["wsA", 3_000]]));
    expect(plan.runIds).toEqual(["wsA"]);
  });

  it("keeps the N most-recent runs per project", async () => {
    const inv = [
      info({ id: "p1-old", projectId: "p1", startedAt: 1 }),
      info({ id: "p1-mid", projectId: "p1", startedAt: 2 }),
      info({ id: "p1-new", projectId: "p1", startedAt: 3 }),
      info({ id: "p2-only", projectId: "p2", startedAt: 1 }),
    ];
    expect(planGc(inv, { keepPerProject: 1 }, 1000).runIds.sort()).toEqual(["p1-mid", "p1-old"]);
  });

  it("prunes runs finished older than the age limit", async () => {
    const inv = [info({ id: "fresh", finishedAt: 950 }), info({ id: "stale", finishedAt: 100 })];
    expect(planGc(inv, { maxAgeMs: 500 }, 1000).runIds).toEqual(["stale"]);
  });

  it("never prunes queued or running runs", async () => {
    const inv = [info({ id: "run", status: "running", finishedAt: null, startedAt: 0 }), info({ id: "queued", status: "queued", finishedAt: null, startedAt: 0 })];
    expect(planGc(inv, { maxAgeMs: 1, keepPerProject: 0 }, 1_000_000).runIds).toEqual([]);
  });

  it("prunes oldest runs until artifact bytes fit the quota", async () => {
    const inv = [
      info({ id: "old", startedAt: 1, artifactBytes: 100 }),
      info({ id: "mid", startedAt: 2, artifactBytes: 100 }),
      info({ id: "new", startedAt: 3, artifactBytes: 100 }),
    ];
    const plan = planGc(inv, { maxArtifactBytes: 150 }, 1000);
    expect(plan.runIds).toEqual(["old", "mid"]); // 300 → drop oldest two → 100 ≤ 150
    expect(plan.freedBytes).toBe(200);
  });
});

describe("parseRetentionPolicy / hasRetentionPolicy", () => {
  it("reads env vars and ignores invalid/zero", async () => {
    expect(parseRetentionPolicy({ FW_RETENTION_RUNS: "5", FW_RETENTION_DAYS: "7", FW_ARTIFACT_QUOTA_BYTES: "1000" })).toEqual({
      keepPerProject: 5,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      maxArtifactBytes: 1000,
    });
    expect(parseRetentionPolicy({ FW_RETENTION_RUNS: "0", FW_RETENTION_DAYS: "nope" })).toEqual({});
    expect(hasRetentionPolicy({})).toBe(false);
    expect(hasRetentionPolicy({ keepPerProject: 1 })).toBe(true);
  });
});

describe("runGc (store + disk)", () => {
  let dir: string;
  let logsRoot: string;
  let store: RunStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "fw-gc-"));
    logsRoot = join(dir, "runs");
    store = await openRunStore(join(dir, "state.db"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seed(id: string, startedAt: number, bytes: number): void {
    store.startRun({ id, pipeline: "p", startedAt, projectId: "p1" });
    store.addStage({ runId: id, stageId: "s", name: "s", status: "success", durationMs: 1, attempts: 1, orderIndex: 0, startedAt, finishedAt: startedAt + 1 });
    store.appendRunEvent({ runId: id, type: "run.started", emittedAt: startedAt, payload: {} });
    store.finishRun(id, { status: "success", exitCode: 0, finishedAt: startedAt + 10, durationMs: 10 });
    store.addArtifact({ runId: id, stageId: "s", name: "out.txt", sizeBytes: bytes, sha256: "h", createdAt: startedAt });
    mkdirSync(join(logsRoot, id, "artifacts"), { recursive: true });
    writeFileSync(join(logsRoot, id, "artifacts", "out.txt"), "x".repeat(bytes));
  }

  it("prunes rows and the on-disk run directory, freeing space", async () => {
    seed("a", 1, 50);
    seed("b", 2, 50);
    seed("c", 3, 50);
    expect((await store.artifactUsage())).toEqual({ count: 3, bytes: 150 });

    const report = await runGc(store, logsRoot, { keepPerProject: 1 }, 1000);
    expect(report.prunedRuns).toBe(2);
    expect(report.freedBytes).toBe(100);

    expect((await store.getRun("c"))).not.toBeNull(); // newest kept
    expect((await store.getRun("a"))).toBeNull();
    expect((await store.getStages("a"))).toEqual([]);
    expect((await store.getRunEvents("a"))).toEqual([]);
    expect((await store.listArtifacts("a"))).toEqual([]);
    expect(existsSync(join(logsRoot, "a"))).toBe(false);
    expect(existsSync(join(logsRoot, "c"))).toBe(true);
    expect((await store.artifactUsage())).toEqual({ count: 1, bytes: 50 });
  });

  it("exposes the quota on /api/storage and prunes per the retention policy via POST /api/admin/gc", async () => {
    const srv: TestServer = await startTestServer({ store, logsRoot, retention: { keepPerProject: 1, maxArtifactBytes: 1000 } });
    const base = srv.base;
    // Seed AFTER boot: composeExecution runs a startup GC sweep when a policy is
    // present, so seed once the host (and its empty-store sweep) is up. With
    // keepPerProject:1, "a" (older) is the prune target, "b" survives.
    seed("a", 1, 50);
    seed("b", 2, 50);
    try {
      const usage = await (await fetch(`${base}/api/storage`)).json();
      expect(() => StorageUsageDtoSchema.parse(usage)).not.toThrow();
      expect(usage).toMatchObject({ artifacts: { count: 2, bytes: 100 }, quota: 1000 });

      // Empty-body POST with content-type: application/json must carry `"{}"`
      // or Nest's Fastify parser returns 400.
      const report = await (await fetch(`${base}/api/admin/gc`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
      expect(() => GcReportDtoSchema.parse(report)).not.toThrow();
      expect(report).toMatchObject({ prunedRuns: 1 });
      expect((await store.getRun("a"))).toBeNull();
      expect((await store.getRun("b"))).not.toBeNull();
    } finally {
      await srv.close();
    }
  });

  it("manual GC deletes through the CONFIGURED artifact store, not the filesystem", async () => {
    // On an object-store deployment the admin button used to fall back to a
    // FileArtifactStore over logsRoot: rows and local files went, the remote
    // bytes stayed, and the report claimed they were freed.
    const deleted: string[] = [];
    const artifactStore = {
      put: async () => {},
      open: async () => null,
      delete: async (runId: string) => {
        deleted.push(runId);
      },
    };
    const srv: TestServer = await startTestServer({ store, logsRoot, artifactStore, retention: { keepPerProject: 1 } });
    seed("a", 1, 50);
    seed("b", 2, 50);
    try {
      const report = await (await fetch(`${srv.base}/api/admin/gc`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
      expect(report).toMatchObject({ prunedRuns: 1 });
      expect(deleted).toEqual(["a"]);
    } finally {
      await srv.close();
    }
  });
});
