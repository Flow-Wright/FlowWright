// --- queries ---------------------------------------------------------------
import { dirname, join } from "node:path";
import { cacheUsage, type RunDayRow } from "@flowwright/runtime";
import type {
  ArtifactDto,
  MetricsSummaryDto,
  ProjectDetailDto,
  ProjectWithStatusDto,
  QueueStatsDto,
  RunComparisonDto,
  RunSummaryDto,
  SearchResultDto,
  StorageUsageDto,
  TestResultsDto,
  TestSuiteDto,
  WorkerDetailDto,
  WorkerDto,
} from "@flowwright/api-contract";
import { deriveWorkers, summarizeQueueCapacity } from "../capacity.js";
import type { Principal } from "../auth.js";
import { buildRunComparison } from "../compare.js";
import { looksLikeJunit, parseJunitXml } from "../junit.js";
import { artifactStoreOf, fail, now, ok, recordAudit, type ServiceContext, type ServiceResult } from "./kernel.js";

/** The set of workspace ids a principal may read, or `"all"` for instance admins. */
export async function accessibleWorkspaceIds(
  ctx: ServiceContext,
  principal: Principal
): Promise<"all" | Set<string>> {
  if (principal.role === "admin") return "all";
  return new Set(
    (await ctx.store.listWorkspacesForUser(principal.id)).map((w) => w.id)
  );
}

/** How many recent runs a project's success rate is averaged over. */
export const SUCCESS_RATE_WINDOW = 50;

/** Success share over the recent terminal (success/failed) runs, as a 0–100
 * percentage; null when none have finished yet. Running/queued/skipped runs are
 * excluded from the denominator. */
export function successRate(
  runs: ReadonlyArray<{ status: string }>
): number | null {
  let success = 0;
  let terminal = 0;
  for (const r of runs) {
    if (r.status === "success") {
      success += 1;
      terminal += 1;
    } else if (r.status === "failed") {
      terminal += 1;
    }
  }
  return terminal === 0 ? null : Math.round((success / terminal) * 100);
}

export async function listProjects(
  ctx: ServiceContext,
  principal: Principal
): Promise<ProjectWithStatusDto[]> {
  const scope = await accessibleWorkspaceIds(ctx, principal);
  const projects = (await ctx.store.listProjects()).filter(
    (p) => scope === "all" || scope.has(p.workspaceId)
  );
  return Promise.all(
    projects.map(async (p) => {
      const recent = await ctx.store.listProjectRuns(p.id, SUCCESS_RATE_WINDOW);
      const last = recent[0] ?? null;
      return {
        ...p,
        lastRun: last
          ? { id: last.id, status: last.status, finishedAt: last.finishedAt }
          : null,
        successRate: successRate(recent),
      };
    })
  );
}

export async function listRuns(
  ctx: ServiceContext,
  principal: Principal,
  limit = 100
): Promise<RunSummaryDto[]> {
  const scope = await accessibleWorkspaceIds(ctx, principal);
  return scope === "all"
    ? ctx.store.listRuns(limit)
    : ctx.store.listRunsForWorkspaces([...scope], limit);
}

/** Compare a target run against a baseline. With no `baseId`, the baseline
 * is the most recent successful run of the same project that started earlier. */
export async function compareRuns(
  ctx: ServiceContext,
  targetId: string,
  baseId?: string
): Promise<ServiceResult<RunComparisonDto>> {
  const target = await ctx.store.getRun(targetId);
  if (target === null)
    return fail({
      kind: "not_found",
      message: "run not found",
      code: "runs.notFound",
    });

  let base = null as Awaited<ReturnType<typeof ctx.store.getRun>>;
  if (baseId !== undefined) {
    base = await ctx.store.getRun(baseId);
    if (base === null)
      return fail({
        kind: "not_found",
        message: "comparison run not found",
        code: "runs.comparisonNotFound",
      });
  } else {
    if (target.projectId === null)
      return fail({
        kind: "invalid",
        message: "run has no project to pick a baseline from",
        code: "runs.noProjectForBaseline",
      });
    base =
      (await ctx.store.listProjectRuns(target.projectId)).find(
        (r) =>
          r.id !== target.id &&
          r.status === "success" &&
          r.startedAt < target.startedAt
      ) ?? null;
    if (base === null)
      return fail({
        kind: "not_found",
        message: "no earlier successful run to compare against",
        code: "runs.noSuccessfulBaseline",
      });
  }
  if (
    base.workspaceId !== target.workspaceId ||
    base.projectId !== target.projectId
  ) {
    return fail({
      kind: "invalid",
      message: "comparison run must belong to the same project and workspace",
      code: "runs.comparisonScopeMismatch",
    });
  }
  return ok(
    buildRunComparison(
      base,
      target,
      await ctx.store.getStages(base.id),
      await ctx.store.getStages(targetId)
    )
  );
}

/** Collected outputs of a run, newest-path-first listing by name. */
export async function listArtifacts(
  ctx: ServiceContext,
  runId: string
): Promise<ArtifactDto[]> {
  return ctx.store.listArtifacts(runId);
}

/** Aggregate storage usage from control-plane-visible storage roots. */
export async function storageUsage(
  ctx: ServiceContext
): Promise<StorageUsageDto> {
  return {
    artifacts: await ctx.store.artifactUsage(),
    cache: cacheUsage(join(dirname(ctx.logsRoot), "cache")),
  };
}

/** Parse a run's JUnit report artifacts into test results, each suite
 * linked to the stage whose artifact it came from. */
export async function testResults(
  ctx: ServiceContext,
  runId: string
): Promise<TestResultsDto> {
  const suites: TestSuiteDto[] = [];
  for (const a of await ctx.store.listArtifacts(runId)) {
    if (!a.name.toLowerCase().endsWith(".xml") || a.sizeBytes > 8 * 1024 * 1024)
      continue;
    let content: string;
    try {
      // Through the configured store, not the local filesystem: with a remote
      // artifact store the old direct read found nothing and every run silently
      // reported no tests.
      const opened = await artifactStoreOf(ctx).open(runId, a.name);
      if (opened === null) continue;
      const chunks: Buffer[] = [];
      for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk as Buffer));
      content = Buffer.concat(chunks).toString("utf8");
    } catch {
      continue;
    }
    if (!looksLikeJunit(content)) continue;
    for (const s of parseJunitXml(content))
      suites.push({ ...s, stageId: a.stageId, artifact: a.name });
  }
  const totals = suites.reduce(
    (t, s) => ({
      tests: t.tests + s.tests,
      failures: t.failures + s.failures,
      errors: t.errors + s.errors,
      skipped: t.skipped + s.skipped,
      timeMs: t.timeMs + s.timeMs,
    }),
    { tests: 0, failures: 0, errors: 0, skipped: 0, timeMs: 0 }
  );
  return { suites, totals };
}

export async function getProjectDetail(
  ctx: ServiceContext,
  id: string,
  principal: Principal
): Promise<ServiceResult<ProjectDetailDto>> {
  const project = await ctx.store.getProject(id);
  if (project === null)
    return fail({
      kind: "not_found",
      message: "project not found",
      code: "projects.notFound",
    });
  // a project in a workspace the caller can't access is invisible (404).
  const scope = await accessibleWorkspaceIds(ctx, principal);
  if (scope !== "all" && !scope.has(project.workspaceId))
    return fail({
      kind: "not_found",
      message: "project not found",
      code: "projects.notFound",
    });
  return ok({ project, runs: await ctx.store.listProjectRuns(id, 50) });
}

export async function queueStats(ctx: ServiceContext): Promise<QueueStatsDto> {
  const base = ctx.queue
    ? await ctx.queue.stats()
    : { queued: 0, running: 0, concurrency: 0 };
  // explain the queue by capacity state (why runs are waiting).
  const byCapacityState = summarizeQueueCapacity(
    await ctx.store.listQueuedRunsWithRouting(),
    deriveWorkers(await ctx.store.listWorkers(), now(ctx))
  );
  return { ...base, byCapacityState };
}

/** Free-text run search (additive read for the dashboard command palette). An
 * empty query returns nothing; results are capped to keep the response small. */
export async function searchRuns(
  ctx: ServiceContext,
  principal: Principal,
  query: string,
  limit?: number
): Promise<SearchResultDto> {
  const q = query.trim();
  if (q === "") return { runs: [] };
  const cap = Math.min(Math.max(1, limit ?? 20), 50);
  const scope = await accessibleWorkspaceIds(ctx, principal);
  return {
    runs:
      scope === "all"
        ? await ctx.store.searchRuns(q, cap)
        : await ctx.store.searchRunsForWorkspaces(q, [...scope], cap),
  };
}

/** How many days back the dashboard success/duration window covers. */
const SUMMARY_WINDOW_DAYS = 7;
/** How many days the throughput chart covers (two 7-day halves for the trend delta). */
const THROUGHPUT_WINDOW_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Zero-fill sparse per-day buckets into a dense `days`-long series ending today (UTC). */
export function fillDailyBuckets(
  rows: RunDayRow[],
  nowMs: number,
  days: number
): RunDayRow[] {
  const byDay = new Map(rows.map((r) => [r.dayStartMs, r]));
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return Array.from({ length: days }, (_, i) => {
    const dayStartMs = today - (days - 1 - i) * DAY_MS;
    return byDay.get(dayStartMs) ?? { dayStartMs, total: 0, success: 0, failed: 0 };
  });
}

/** Time-window run aggregates for the dashboard (additive read): success rate,
 * average/p95 duration over the last {@link SUMMARY_WINDOW_DAYS} days, plus 24h
 * throughput. Derived in SQL by {@link RunStore.summarizeRuns}. */
export async function metricsSummary(
  ctx: ServiceContext,
  principal: Principal
): Promise<MetricsSummaryDto> {
  const nowMs = now(ctx);
  const scope = await accessibleWorkspaceIds(ctx, principal);
  const window =
    scope === "all"
      ? await ctx.store.summarizeRuns(nowMs - SUMMARY_WINDOW_DAYS * DAY_MS)
      : await ctx.store.summarizeRunsForWorkspaces(
          nowMs - SUMMARY_WINDOW_DAYS * DAY_MS,
          [...scope]
        );
  const day =
    scope === "all"
      ? await ctx.store.summarizeRuns(nowMs - DAY_MS)
      : await ctx.store.summarizeRunsForWorkspaces(nowMs - DAY_MS, [...scope]);
  const throughputSince = nowMs - THROUGHPUT_WINDOW_DAYS * DAY_MS;
  const daily =
    scope === "all"
      ? await ctx.store.summarizeRunsDaily(throughputSince)
      : await ctx.store.summarizeRunsDailyForWorkspaces(throughputSince, [...scope]);
  const decided = window.success + window.failed;
  return {
    windowDays: SUMMARY_WINDOW_DAYS,
    successRate:
      decided > 0 ? Math.round((window.success / decided) * 100) : null,
    avgDurationMs: window.avgDurationMs,
    p95DurationMs: window.p95DurationMs,
    runs24h: day.total,
    total: window.total,
    daily: fillDailyBuckets(daily, nowMs, THROUGHPUT_WINDOW_DAYS),
  };
}

export async function listWorkers(ctx: ServiceContext): Promise<WorkerDto[]> {
  // The configured proxy revision lets the read flag inheriting workers
  // that are still on a prior revision (restart pending).
  const proxy = await ctx.store.getOutboundProxy();
  return deriveWorkers(await ctx.store.listWorkers(), now(ctx), proxy?.revision ?? null);
}

/** A worker plus the recent runs it executed (CP-detail). 404 if no such worker. */
export async function getWorkerDetail(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<WorkerDetailDto>> {
  const worker = (await listWorkers(ctx)).find((w) => w.id === id);
  if (worker === undefined)
    return fail({
      kind: "not_found",
      message: "worker not found",
      code: "workers.notFound",
    });
  return ok({ worker, runs: await ctx.store.listRunsByWorker(id, 50) });
}

export async function setWorkerDraining(
  ctx: ServiceContext,
  id: string,
  draining: boolean
): Promise<ServiceResult<{ draining: boolean }>> {
  if (!(await ctx.store.setWorkerDraining(id, draining)))
    return fail({
      kind: "not_found",
      message: "worker not found",
      code: "workers.notFound",
    });
  await recordAudit(ctx, draining ? "worker.drain" : "worker.resume", id);
  return ok({ draining });
}

export async function removeWorker(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<{ removed: boolean }>> {
  const removed = await ctx.store.removeWorker(id);
  if (removed) await recordAudit(ctx, "worker.remove", id);
  return ok({ removed });
}
