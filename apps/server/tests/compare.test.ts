import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore, type StageRow } from "@flowwright/runtime";
import { RunComparisonDtoSchema, type RunSummaryDto, type StageComparisonDto, type StageDto } from "@flowwright/api-contract";
import { buildRunComparison, compareRuns, type ServiceContext } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

function run(over: Partial<RunSummaryDto>): RunSummaryDto {
  return { id: "r", pipeline: "p", status: "success", startedAt: 0, finishedAt: 100, durationMs: 100, exitCode: 0, gitBranch: null, gitSha: null, projectId: "p1", workspaceId: "ws-default", runNumber: null, triggeredBy: null, workerId: null, requiredLabels: [], requiredCapabilities: [], priority: 0, ...over };
}
function stage(id: string, status: string, durationMs: number, name = id): StageDto {
  return { runId: "r", stageId: id, name, status, durationMs, attempts: 1, orderIndex: 0, startedAt: 0, finishedAt: durationMs };
}

describe("buildRunComparison", () => {
  it("classifies status changes, added/removed, and slower/faster stages", async () => {
    const base = run({ id: "b", durationMs: 1000 });
    const target = run({ id: "t", status: "failed", exitCode: 1, durationMs: 1400 });
    const cmp = buildRunComparison(
      base,
      target,
      [stage("build", "success", 1000), stage("test", "success", 1000), stage("deploy", "success", 50)],
      [stage("build", "success", 1000), stage("test", "failed", 1000), stage("lint", "success", 30)],
    );

    const by = Object.fromEntries(cmp.stages.map((s: StageComparisonDto) => [s.stageId, s]));
    expect(by.test!.change).toBe("status-changed");
    expect(by.test).toMatchObject({ baseStatus: "success", targetStatus: "failed" });
    expect(by.lint!.change).toBe("added");
    expect(by.lint).toMatchObject({ baseStatus: null, targetStatus: "success" });
    expect(by.deploy!.change).toBe("removed");
    expect(by.deploy).toMatchObject({ targetStatus: null, baseStatus: "success" });
    expect(by.build!.change).toBe("unchanged");
    expect(cmp.durationDeltaMs).toBe(400);
  });

  it("flags slower/faster only past the jitter floor", async () => {
    const base = run({ id: "b" });
    const target = run({ id: "t" });
    const cmp = buildRunComparison(base, target, [stage("a", "success", 1000), stage("b", "success", 1000), stage("c", "success", 1000)], [stage("a", "success", 1200), stage("b", "success", 800), stage("c", "success", 1050)]);
    const by = Object.fromEntries(cmp.stages.map((s: StageComparisonDto) => [s.stageId, s]));
    expect(by.a!.change).toBe("slower"); // +200
    expect(by.a!.durationDeltaMs).toBe(200);
    expect(by.b!.change).toBe("faster"); // -200
    expect(by.c!.change).toBe("unchanged"); // +50 < floor
  });

  it("orders stages by the target run, then base-only stages", async () => {
    const cmp = buildRunComparison(run({ id: "b" }), run({ id: "t" }), [stage("x", "success", 10), stage("gone", "success", 10)], [stage("x", "success", 10), stage("y", "success", 10)]);
    expect(cmp.stages.map((s: StageComparisonDto) => s.stageId)).toEqual(["x", "y", "gone"]);
  });
});

describe("compareRuns service + HTTP", () => {
  let dir: string;
  let store: RunStore;
  let srv: TestServer | undefined;
  let base: string;

  function ctx(): ServiceContext {
    return { store, logsRoot: join(dir, "runs"), env: {}, genId: () => "x" };
  }
  function seed(id: string, status: string, startedAt: number, stages: Array<[string, string, number]>): void {
    store.startRun({ id, pipeline: "p", startedAt, projectId: "p1" });
    stages.forEach(([sid, st, dur], i) =>
      store.addStage({ runId: id, stageId: sid, name: sid, status: st, durationMs: dur, attempts: 1, orderIndex: i, startedAt, finishedAt: startedAt + dur } satisfies StageRow),
    );
    store.finishRun(id, { status, exitCode: status === "success" ? 0 : 1, finishedAt: startedAt + 200, durationMs: 200 });
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-compare-"));
    store = await openRunStore(join(dir, "state.db"));
    store.addProject({ id: "p1", workspaceId: "ws-default", slug: "p", name: "app", repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
    seed("ok1", "success", 100, [["build", "success", 50], ["test", "success", 50]]);
    seed("ok2", "success", 200, [["build", "success", 50], ["test", "success", 50]]);
    seed("bad", "failed", 300, [["build", "success", 50], ["test", "failed", 50]]);
    srv = await startTestServer({ store, logsRoot: join(dir, "runs") });
    base = srv.base;
  });
  afterEach(async () => {
    if (srv) await srv.close();
    srv = undefined;
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("auto-picks the most recent earlier successful run as the baseline", async () => {
    const r = await compareRuns(ctx(), "bad");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.base.id).toBe("ok2"); // most recent success before `bad`
      expect(r.value.stages.find((s: StageComparisonDto) => s.stageId === "test")?.change).toBe("status-changed");
    }
  });

  it("compares against an explicit baseId", async () => {
    const r = await compareRuns(ctx(), "bad", "ok1");
    expect(r.ok && r.value.base.id).toBe("ok1");
  });

  it("errors for unknown runs and when no baseline exists", async () => {
    expect(await compareRuns(ctx(), "nope")).toMatchObject({ ok: false, error: { kind: "not_found" } });
    expect(await compareRuns(ctx(), "bad", "nope")).toMatchObject({ ok: false, error: { kind: "not_found" } });
    expect(await compareRuns(ctx(), "ok1")).toMatchObject({ ok: false, error: { kind: "not_found" } }); // nothing earlier
  });

  it("serves a schema-valid comparison over HTTP", async () => {
    const body = await (await fetch(`${base}/api/runs/bad/compare`)).json();
    expect(() => RunComparisonDtoSchema.parse(body)).not.toThrow();
    expect(body).toMatchObject({ base: { id: "ok2" }, target: { id: "bad" } });

    const explicit = (await (await fetch(`${base}/api/runs/bad/compare?against=ok1`)).json()) as { base: { id: string } };
    expect(explicit.base.id).toBe("ok1");
    expect((await fetch(`${base}/api/runs/nope/compare`)).status).toBe(404);
  });
});
