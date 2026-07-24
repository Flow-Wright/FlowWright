/**
 * Application services — the control-plane use cases, free of any HTTP/transport
 * knowledge. Nest controllers parse the request, authenticate/authorize, then
 * call these; a service returns a typed value or a {@link ServiceError} that the
 * controller maps to a status code.
 *
 * This is the service seam consumed by transport hosts and covered by package
 * tests.
 */
import { newId } from "./ids.js";
import {
  evaluatePolicy,
  validateExecutionPlan,
  validateProjectRouting,
  type ExecutionPlan,
  type Policy,
  type PolicyViolation,
} from "@flowwright/core";
import {
  DEFAULT_WORKSPACE_ID,
  FileArtifactStore,
  FileLogStore,
  LocalShellExecutor,
  createEventLogSubscriber,
  createHistorySubscriber,
  runPlan,
  slugifyName,
  type ArtifactStore,
  type CredentialRow,
  type LogStore,
  type ProjectRow,
  type ProjectConfig,
  type ProjectConfigVersionRow,
  type RunDayRow,
  type RunStore,
  type StepExecutor,
} from "@flowwright/runtime";
import { deriveWorkers, summarizeQueueCapacity } from "./capacity.js";
import type { AuthMode, Principal } from "./auth.js";
import {
  parseCreateCredentialRequest,
  parseCreateProjectRequest,
  parseCredentialWorkerLabelsRequest,
  parseRotateCredentialRequest,
  type CreateBuiltinCredentialRequest,
  type CredentialDetailDto,
  type CredentialDto,
  type RotateCredentialRequest,
  type CancelResultDto,
  type ProjectDetailDto,
  type ProjectDto,
  type ProjectWithStatusDto,
  type ArtifactDto,
  type AuditEventDto,
  type MetricsSummaryDto,
  type MfaPolicy,
  type RegistrationMode,
  type QueueStatsDto,
  type RunComparisonDto,
  type RunSummaryDto,
  type SearchResultDto,
  type StorageUsageDto,
  type TestResultsDto,
  type TestSuiteDto,
  type WorkerDto,
  type WorkerDetailDto,
} from "@flowwright/api-contract";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cacheUsage } from "@flowwright/runtime";
import { buildRunComparison } from "./compare.js";
import { looksLikeJunit, parseJunitXml } from "./junit.js";
import { validateCron } from "./cron.js";
import { runProject } from "./projects.js";
import { encryptSecret } from "./secrets.js";
import { reencryptAll, type KeyRotationReport } from "./key-rotation.js";
import type { RunQueue } from "./queue.js";
import type { MetricsRegistry } from "./metrics-registry.js";
import type { EventNotifier } from "./event-notifier.js";
import type {
  ProviderAdapterFactories,
  SourceControlProviderRegistry,
} from "./source-control/provider-adapter.js";

/** Execution context a service needs — no request, response, token, or webhook secret. */
export interface ServiceContext {
  store: RunStore;
  logsRoot: string;
  env: Record<string, string>;
  genId: () => string;
  cwd?: string;
  policy?: Policy;
  executor?: StepExecutor;
  queue?: RunQueue;
  now?: () => number;
  /** Key to encrypt/decrypt this project's secrets. Undefined → secrets disabled. */
  secretKey?: Buffer;
  /** The principal performing the action, recorded in the audit log. */
  actor?: string;
  /** In-process runtime metrics registry, when the host wires one. */
  metrics?: MetricsRegistry;
  /** Run-event fanout notifier: wakes SSE streamers on append. */
  notifier?: EventNotifier;
  /** Where artifact bytes live. Default: filesystem under `logsRoot`. */
  artifactStore?: ArtifactStore;
  /** Where per-stage log bytes live. Default: filesystem under `logsRoot`. */
  logStore?: LogStore;
  /** Registered source-control provider adapters. Absent → no
   * provider integrations available. */
  providerRegistry?: SourceControlProviderRegistry;
  /** App-layer adapter constructors, keyed by provider name. The host
   * injects these so the provider registry can be rebuilt from DB config without
   * control-plane importing a provider SDK. Absent → no real providers can be built. */
  providerFactories?: ProviderAdapterFactories;
  /** Public base URL of this control plane, for provider callback/webhook
   * URLs. Absent → provider status links are omitted (execution unaffected). */
  externalBaseUrl?: string;
  /** Email delivery adapter. Absent → email channel disabled;
   * verification and test emails fail with a clear error. */
  emailAdapter?: import("./notifications-email.js").EmailDeliveryAdapter;
  /** Live email circuit-breaker state (metrics), when the delivery worker runs in-process. */
  emailCircuitOpen?: () => boolean;
  /** Webhook channel sender: proxy-aware fetch for test sends. */
  webhookSender?: { fetch: typeof globalThis.fetch };
  /** Boot-default MFA policy. A persisted meta override wins; the login
   * and step-up services read the effective value from `store` + this default. */
  mfaPolicy?: MfaPolicy;
  /** Boot-default self-service registration mode. A persisted meta
   * override wins; the register service reads the effective value from `store`. */
  registrationMode?: RegistrationMode;
  /** Boot-default auth mode. The register service reads the effective value to
   * reject registration on an auth-disabled instance. */
  authMode?: AuthMode;
  /** The outbound-proxy revision this process actually booted with.
   * The admin read compares it to the configured revision to flag a pending
   * restart. Absent → treated as up to date (no restart pending). */
  outboundProxyActiveRevision?: number;
  /** Hot-apply an SMTP config change to the running email delivery worker.
   * Injected by the host so control-plane stays SMTP-free; absent
   * in contexts with no worker (CLI, boot before the worker starts). */
  smtpApply?: (row: import("@flowwright/runtime").SmtpConfigRow | null) => void;
  /** Ephemeral Git proxy env builder for clone/fetch. Threaded into
   * `runProject`; absent → direct git. */
  gitProxyEnv?: (repoUrl: string) => Record<string, string>;
}

/** The configured {@link ArtifactStore}, defaulting to the filesystem layout. */
export function artifactStoreOf(ctx: ServiceContext): ArtifactStore {
  return ctx.artifactStore ?? new FileArtifactStore(ctx.logsRoot);
}

/** The configured {@link LogStore}, defaulting to the filesystem layout. */
export function logStoreOf(ctx: ServiceContext): LogStore {
  return ctx.logStore ?? new FileLogStore(ctx.logsRoot);
}

export type ServiceError = (
  | { kind: "not_found"; message: string }
  | { kind: "unauthorized"; message: string }
  | { kind: "conflict"; message: string }
  | { kind: "forbidden"; message: string; violations?: PolicyViolation[] }
  | { kind: "invalid"; message: string; details?: unknown }
) & {
  code?: string;
  params?: Record<string, string | number | boolean | null>;
};

export type ServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export const ok = <T>(value: T): ServiceResult<T> => ({ ok: true, value });
export const fail = (error: ServiceError): ServiceResult<never> => ({
  ok: false,
  error,
});
export const invalid = (message: string, details?: unknown): ServiceResult<never> =>
  fail(details === undefined ? { kind: "invalid", message } : { kind: "invalid", message, details });
export const forbidden = (message: string): ServiceResult<never> =>
  fail({ kind: "forbidden", message });
export const notFound = (message: string): ServiceResult<never> =>
  fail({ kind: "not_found", message });
export const conflict = (message: string): ServiceResult<never> =>
  fail({ kind: "conflict", message });
const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

/** True when a store write failed a UNIQUE constraint — covers both node:sqlite
 * (`errcode` 2067 / "UNIQUE constraint failed") and PostgreSQL (`code` 23505).
 * Lets identity services translate a duplicate-name/email race into a clean
 * conflict instead of a 500. */
export function isUniqueViolation(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const err = e as { code?: unknown; errcode?: unknown; message?: unknown };
  return (
    err.code === "23505" ||
    err.errcode === 2067 ||
    (typeof err.message === "string" && err.message.includes("UNIQUE constraint failed"))
  );
}

/** Append an immutable audit record. Best-effort: never fails the mutation. */
export async function recordAudit(
  ctx: ServiceContext,
  action: string,
  target: string,
  details?: Record<string, unknown>,
  workspaceId?: string | null
): Promise<void> {
  try {
    await ctx.store.appendAudit({
      at: now(ctx),
      actor: ctx.actor ?? "anonymous",
      action,
      target,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(details ? { details: JSON.stringify(details) } : {}),
    });
  } catch {
    /* audit is append-only and best-effort; a write error never blocks the command */
  }
}

/** The editable-config slice of a project (what revision history snapshots). */
function projectConfigOf(p: ProjectRow): ProjectConfig {
  return {
    name: p.name,
    repo: p.repo,
    branch: p.branch,
    file: p.file,
    setup: p.setup,
    schedule: p.schedule,
    requiredLabels: p.requiredLabels,
    requiredCapabilities: p.requiredCapabilities,
    priority: p.priority,
    maxConcurrency: p.maxConcurrency,
    preferredLabels: p.preferredLabels,
  };
}

/** Record a project config snapshot (revision history). Not wrapped in the
 * best-effort audit try/catch: a snapshot write error should surface.
 * Sequential insert, not one txn with the project write — a crash
 * between the two leaves a project with no initial revision (the read path
 * tolerates empty history, the next update backfills). Upgrade to an
 * addProjectWithVersion store method if crash-consistency ever matters. */
async function snapshotProjectConfig(ctx: ServiceContext, p: ProjectRow): Promise<void> {
  await ctx.store.addProjectConfigVersion({
    projectId: p.id,
    workspaceId: p.workspaceId,
    at: now(ctx),
    actor: ctx.actor ?? "anonymous",
    config: projectConfigOf(p),
  });
}

/** Default and hard-cap page sizes for the audit log. The audit table
 * grows with every mutating operation, so reads are always bounded — a caller
 * can page backwards with the `before` seq cursor but never pull the whole log. */
export const AUDIT_DEFAULT_LIMIT = 200;
export const AUDIT_MAX_LIMIT = 500;

export async function listAudit(
  ctx: ServiceContext,
  opts?: {
    target?: string;
    actor?: string;
    workspaceId?: string;
    limit?: number;
    before?: number;
  }
): Promise<AuditEventDto[]> {
  const limit =
    opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(Math.floor(opts.limit), AUDIT_MAX_LIMIT)
      : AUDIT_DEFAULT_LIMIT;
  const before =
    opts?.before !== undefined && Number.isFinite(opts.before)
      ? opts.before
      : undefined;
  return ctx.store.listAudit({
    ...(opts?.target !== undefined ? { target: opts.target } : {}),
    ...(opts?.actor !== undefined ? { actor: opts.actor } : {}),
    ...(opts?.workspaceId !== undefined
      ? { workspaceId: opts.workspaceId }
      : {}),
    limit,
    ...(before !== undefined ? { before } : {}),
  });
}

// --- queries ---------------------------------------------------------------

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
      content = readFileSync(
        join(ctx.logsRoot, runId, "artifacts", a.name),
        "utf8"
      );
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

// --- commands --------------------------------------------------------------

/** Config-time routing policy gate: disallowed routing can't be saved. */
function routingPolicyError(
  ctx: ServiceContext,
  worker:
    | {
        requiredLabels?: string[] | undefined;
        requiredCapabilities?: string[] | undefined;
      }
    | undefined
): ServiceError | null {
  if (ctx.policy === undefined) return null;
  const result = validateProjectRouting(
    {
      requiredLabels: worker?.requiredLabels ?? [],
      requiredCapabilities: worker?.requiredCapabilities ?? [],
    },
    ctx.policy
  );
  return result.ok
    ? null
    : {
        kind: "forbidden",
        message: "routing policy violation",
        violations: result.violations,
      };
}

/** Enforce a workspace's routing ceiling: every required/preferred worker
 * label must be within the workspace's allowed set. Null allowed = unrestricted. */
function workspaceLabelError(
  workspace: { allowedLabels: string[] | null },
  requiredLabels: string[],
  preferredLabels: string[]
): ServiceError | null {
  if (workspace.allowedLabels === null) return null;
  const allowed = new Set(workspace.allowedLabels);
  const bad = [...new Set([...requiredLabels, ...preferredLabels])].filter(
    (l) => !allowed.has(l)
  );
  return bad.length === 0
    ? null
    : {
        kind: "forbidden",
        message: `worker labels not allowed in this workspace: ${bad.join(
          ", "
        )}`,
      };
}

export async function createProject(
  ctx: ServiceContext,
  body: unknown
): Promise<ServiceResult<ProjectDto>> {
  const parsed = parseCreateProjectRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const p = parsed.value;
  if (p.schedule !== undefined) {
    const cronErr = validateCron(p.schedule);
    if (cronErr !== null) return fail({ kind: "invalid", message: cronErr });
  }
  const routingErr = routingPolicyError(ctx, p.worker);
  if (routingErr !== null) return fail(routingErr);
  // a project may be created in a chosen workspace (default `Default`); the
  // target must exist.
  const workspaceId = p.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const workspace = await ctx.store.getWorkspace(workspaceId);
  if (workspace === null)
    return fail({
      kind: "invalid",
      message: `workspace "${workspaceId}" does not exist`,
    });
  // routing ceiling: a project's worker labels must be within the workspace's allowed set.
  const labelErr = workspaceLabelError(
    workspace,
    p.worker?.requiredLabels ?? [],
    p.worker?.preferredLabels ?? []
  );
  if (labelErr !== null) return fail(labelErr);
  // Project names are unique per workspace (a workspace scopes one org, whose repo
  // names don't collide). The slug — derived from the name — is the URL segment and
  // the uniqueness key; reject a colliding name rather than silently suffixing it.
  // The (workspace_id, slug) unique index backstops the check against a race.
  const slug = slugifyName(p.name);
  if ((await ctx.store.getProjectBySlug(workspaceId, slug)) !== null)
    return fail({ kind: "invalid", message: `a project named "${p.name}" already exists in this workspace`, code: "projects.duplicateName" });
  const project: ProjectRow = {
    id: newId("proj", 4),
    workspaceId,
    slug,
    name: p.name,
    repo: p.repo,
    branch: p.branch ?? null,
    file: p.file ?? "pipeline.ts",
    setup: p.setup ?? null,
    schedule: p.schedule ?? null,
    archived: false,
    createdAt: now(ctx),
    requiredLabels: p.worker?.requiredLabels ?? [],
    requiredCapabilities: p.worker?.requiredCapabilities ?? [],
    priority: p.priority ?? 0,
    maxConcurrency: p.maxConcurrency ?? null,
    preferredLabels: p.worker?.preferredLabels ?? [],
  };
  await ctx.store.addProject(project);
  await snapshotProjectConfig(ctx, project);
  await recordAudit(
    ctx,
    "project.create",
    project.id,
    {
      name: project.name,
      repo: project.repo,
      ...(project.requiredLabels.length > 0
        ? { requiredLabels: project.requiredLabels }
        : {}),
      ...(project.requiredCapabilities.length > 0
        ? { requiredCapabilities: project.requiredCapabilities }
        : {}),
    },
    project.workspaceId
  );
  return ok(project);
}

export async function updateProject(
  ctx: ServiceContext,
  id: string,
  body: unknown
): Promise<ServiceResult<ProjectDto>> {
  const existing = await ctx.store.getProject(id);
  if (existing === null)
    return fail({
      kind: "not_found",
      message: "project not found",
      code: "projects.notFound",
    });
  const parsed = parseCreateProjectRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const p = parsed.value;
  if (p.schedule !== undefined) {
    const cronErr = validateCron(p.schedule);
    if (cronErr !== null) return fail({ kind: "invalid", message: cronErr });
  }
  const routingErr = routingPolicyError(ctx, p.worker);
  if (routingErr !== null) return fail(routingErr);
  // routing ceiling: the project's (possibly changed) labels must still fit
  // its workspace's allowed set.
  const ws = await ctx.store.getWorkspace(existing.workspaceId);
  if (ws !== null) {
    const labelErr = workspaceLabelError(
      ws,
      p.worker?.requiredLabels ?? [],
      p.worker?.preferredLabels ?? []
    );
    if (labelErr !== null) return fail(labelErr);
  }
  await ctx.store.updateProject(id, {
    name: p.name,
    repo: p.repo,
    branch: p.branch ?? null,
    file: p.file ?? "pipeline.ts",
    setup: p.setup ?? null,
    schedule: p.schedule ?? null,
    requiredLabels: p.worker?.requiredLabels ?? [],
    requiredCapabilities: p.worker?.requiredCapabilities ?? [],
    priority: p.priority ?? 0,
    maxConcurrency: p.maxConcurrency ?? null,
    preferredLabels: p.worker?.preferredLabels ?? [],
  });
  const updated = (await ctx.store.getProject(id)) as ProjectRow;
  await snapshotProjectConfig(ctx, updated);
  await recordAudit(
    ctx,
    "project.update",
    id,
    { name: p.name },
    existing.workspaceId
  );
  return ok(updated);
}

export async function setProjectArchived(
  ctx: ServiceContext,
  id: string,
  archived: boolean
): Promise<ServiceResult<{ archived: boolean }>> {
  const existing = await ctx.store.getProject(id);
  if (existing === null)
    return fail({
      kind: "not_found",
      message: "project not found",
      code: "projects.notFound",
    });
  if (!(await ctx.store.setProjectArchived(id, archived)))
    return fail({
      kind: "not_found",
      message: "project not found",
      code: "projects.notFound",
    });
  await recordAudit(
    ctx,
    archived ? "project.archive" : "project.unarchive",
    id,
    undefined,
    existing.workspaceId
  );
  return ok({ archived });
}

export async function deleteProject(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<{ deleted: boolean }>> {
  const existing = await ctx.store.getProject(id);
  if (existing === null) return ok({ deleted: false });
  const deleted = await ctx.store.deleteProject(id);
  if (deleted)
    await recordAudit(
      ctx,
      "project.delete",
      id,
      undefined,
      existing.workspaceId
    );
  return ok({ deleted });
}

/** Enqueue a dry-run "validate": a worker clones the repo, runs setup, loads
 * `pipeline.ts`, and validates the IR — then stops before executing any stage.
 * Returns the (validation) run id; its outcome is observed via the run console.
 * Advisory: never blocks saving a config. */
export async function validateProject(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<{ runId: string; runNumber: number | null }>> {
  const project = await ctx.store.getProject(id);
  if (project === null)
    return fail({ kind: "not_found", message: "project not found", code: "projects.notFound" });
  const runId = await startProjectRun(ctx, project, ctx.actor ?? "anonymous", { kind: "validation" });
  await recordAudit(ctx, "project.validate", id, { runId }, project.workspaceId);
  const runNumber = (await ctx.store.getRun(runId))?.runNumber ?? null;
  return ok({ runId, runNumber });
}

/** A project's config revision history, newest first. */
export async function listProjectConfigVersions(
  ctx: ServiceContext,
  id: string,
  opts?: { limit?: number; before?: number }
): Promise<ServiceResult<ProjectConfigVersionRow[]>> {
  const existing = await ctx.store.getProject(id);
  if (existing === null)
    return fail({ kind: "not_found", message: "project not found", code: "projects.notFound" });
  return ok(await ctx.store.listProjectConfigVersions(id, opts));
}

/** Restore a config revision by re-applying its snapshot through {@link updateProject}
 * — re-validating it and recording a NEW revision. History is never mutated. */
export async function restoreProjectConfigVersion(
  ctx: ServiceContext,
  id: string,
  seq: number
): Promise<ServiceResult<ProjectDto>> {
  const existing = await ctx.store.getProject(id);
  if (existing === null)
    return fail({ kind: "not_found", message: "project not found", code: "projects.notFound" });
  const version = await ctx.store.getProjectConfigVersion(seq);
  if (version === null || version.projectId !== id)
    return fail({ kind: "not_found", message: "config version not found", code: "projects.versionNotFound" });
  const c = version.config;
  return updateProject(ctx, id, {
    name: c.name,
    repo: c.repo,
    branch: c.branch ?? undefined,
    file: c.file,
    setup: c.setup ?? undefined,
    schedule: c.schedule ?? undefined,
    priority: c.priority,
    maxConcurrency: c.maxConcurrency,
    worker: {
      requiredLabels: c.requiredLabels,
      requiredCapabilities: c.requiredCapabilities,
      preferredLabels: c.preferredLabels,
    },
  });
}

/** Start a run for a project: enqueue it (preferred) or run it fire-and-forget.
 * `priority`  overrides the project's default; `kind: "validation"` makes it a
 * dry-run that stops after the recording pass. Returns the run id. */
export async function startProjectRun(
  ctx: ServiceContext,
  project: ProjectRow,
  triggeredBy: string,
  opts?: { priority?: number; kind?: string }
): Promise<string> {
  if (ctx.queue)
    return ctx.queue.enqueue(
      project,
      triggeredBy,
      opts !== undefined ? opts : undefined
    );
  const runId = ctx.genId();
  void runProject(project, {
    store: ctx.store,
    logsRoot: ctx.logsRoot,
    genId: () => runId,
    env: ctx.env,
    triggeredBy,
    // Queue-less fallback must honor the dry-run flag too, or a no-queue
    // deployment would execute the pipeline instead of merely validating it.
    ...(opts?.kind === "validation" ? { dryRun: true } : {}),
    ...(ctx.policy ? { policy: ctx.policy } : {}),
    ...(ctx.executor ? { executor: ctx.executor } : {}),
    ...(ctx.secretKey !== undefined ? { secretKey: ctx.secretKey } : {}),
    ...(ctx.gitProxyEnv !== undefined ? { gitProxyEnv: ctx.gitProxyEnv } : {}),
  }).catch(() => {});
  return runId;
}

export async function cancelRun(
  ctx: ServiceContext,
  runId: string
): Promise<ServiceResult<CancelResultDto>> {
  const run = await ctx.store.getRun(runId);
  if (run === null)
    return fail({
      kind: "not_found",
      message: "run not found",
      code: "runs.notFound",
    });
  const result = await ctx.store.requestCancel(runId, now(ctx));
  if (result === null)
    return fail({
      kind: "not_found",
      message: "run not found",
      code: "runs.notFound",
    });
  await recordAudit(
    ctx,
    "run.cancel",
    runId,
    { outcome: result.outcome },
    run.workspaceId
  );
  return ok(result);
}

export async function retryRun(
  ctx: ServiceContext,
  runId: string,
  triggeredBy: string
): Promise<ServiceResult<{ runId: string }>> {
  const run = await ctx.store.getRun(runId);
  if (run === null)
    return fail({
      kind: "not_found",
      message: "run not found",
      code: "runs.notFound",
    });
  if (run.projectId === null)
    return fail({
      kind: "conflict",
      message: "only project runs can be retried",
      code: "runs.onlyProjectRunsRetry",
    });
  const project = await ctx.store.getProject(run.projectId);
  if (project === null)
    return fail({
      kind: "conflict",
      message: "project no longer exists",
      code: "runs.projectDeleted",
    });
  const newRunId = await startProjectRun(ctx, project, triggeredBy);
  await recordAudit(ctx, "run.retry", runId, { newRunId }, run.workspaceId);
  return ok({ runId: newRunId });
}

/** Replay an uploaded run's exact stored IR as a new background run. Throws if the stored plan is corrupt (a server fault, not a client error). */
export async function replayRun(
  ctx: ServiceContext,
  runId: string,
  triggeredBy: string
): Promise<ServiceResult<{ runId: string }>> {
  const run = await ctx.store.getRun(runId);
  if (run === null)
    return fail({
      kind: "not_found",
      message: "run not found",
      code: "runs.notFound",
    });
  const planJson = await ctx.store.getRunPlan(runId);
  if (planJson === null)
    return fail({
      kind: "conflict",
      message:
        "no stored plan to replay (project runs are retried, not replayed)",
      code: "runs.noStoredPlan",
    });
  let parsed: unknown;
  try {
    parsed = JSON.parse(planJson);
  } catch {
    throw new Error("stored plan is corrupt");
  }
  const validation = validateExecutionPlan(parsed);
  if (!validation.ok) throw new Error("stored plan is invalid");
  const policyResult = evaluatePolicy(validation.plan, ctx.policy ?? {});
  if (!policyResult.ok)
    return fail({
      kind: "forbidden",
      message: "policy violation",
      code: "runs.policyViolation",
      violations: policyResult.violations,
    });

  const newId = ctx.genId();
  const plan = validation.plan as ExecutionPlan;
  await ctx.store.saveRunPlan(newId, planJson);
  await ctx.store.startRun({
    id: newId,
    pipeline: plan.name,
    startedAt: now(ctx),
    triggeredBy,
  });
  runPlanInBackground(ctx, plan, newId, triggeredBy);
  await recordAudit(
    ctx,
    "run.replay",
    runId,
    { newRunId: newId },
    run.workspaceId
  );
  return ok({ runId: newId });
}

// --- credentials -----------------------------------------------------------

function credentialScopeLabel(c: {
  scopeKind: string;
  scopeRef: string | null;
}): string {
  return c.scopeKind === "project" || c.scopeKind === "workspace"
    ? `${c.scopeKind}:${c.scopeRef ?? ""}`
    : c.scopeKind;
}

/** Serialize a typed credential value into the plaintext stored (encrypted). */
function credentialPlaintext(
  req: CreateBuiltinCredentialRequest | RotateCredentialRequest
): string {
  switch (req.type) {
    case "usernamePassword":
      return JSON.stringify({ username: req.username, password: req.password });
    case "sshPrivateKey":
      return JSON.stringify({
        privateKey: req.privateKey,
        ...(req.passphrase !== undefined ? { passphrase: req.passphrase } : {}),
      });
    case "secretText":
    case "secretFile":
      return req.value;
  }
}

function toCredentialDto(c: CredentialRow): CredentialDto {
  return {
    id: c.id,
    name: c.name,
    type: c.type,
    scopeKind: c.scopeKind,
    scopeRef: c.scopeRef,
    provider: c.provider,
    allowedWorkerLabels: c.allowedWorkerLabels,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    lastUsedAt: c.lastUsedAt,
  };
}

async function credentialWorkspaceId(
  ctx: ServiceContext,
  credential: { scopeKind: string; scopeRef: string | null }
): Promise<string | null> {
  if (credential.scopeKind === "workspace") return credential.scopeRef;
  if (credential.scopeKind === "project" && credential.scopeRef !== null)
    return (
      (await ctx.store.getProject(credential.scopeRef))?.workspaceId ?? null
    );
  return null;
}

export async function listCredentials(
  ctx: ServiceContext,
  scope?: { scopeKind: string; scopeRef?: string | null }
): Promise<ServiceResult<CredentialDto[]>> {
  return ok((await ctx.store.listCredentials(scope)).map(toCredentialDto));
}

export async function createCredential(
  ctx: ServiceContext,
  body: unknown
): Promise<ServiceResult<CredentialDto>> {
  const parsed = parseCreateCredentialRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const req = parsed.value;
  const { name, type, scope } = req;
  const scopeKind = scope.kind;
  const scopeRef =
    scope.kind === "project"
      ? scope.projectId
      : scope.kind === "workspace"
      ? scope.workspaceId
      : null;
  const providerBacked = "providerRef" in req;
  // The built-in store needs a key to encrypt; a provider-backed credential
  // stores nothing, so it does not.
  if (!providerBacked && ctx.secretKey === undefined) {
    return fail({
      kind: "conflict",
      message: "credentials are not configured (set FW_SECRET_KEY)",
      code: "credentials.notConfigured",
    });
  }
  if (
    scope.kind === "project" &&
    (await ctx.store.getProject(scope.projectId)) === null
  ) {
    return fail({
      kind: "not_found",
      message: "project not found",
      code: "projects.notFound",
    });
  }
  if (
    scope.kind === "workspace" &&
    (await ctx.store.getWorkspace(scope.workspaceId)) === null
  ) {
    return fail({
      kind: "not_found",
      message: "workspace not found",
      code: "workspaces.notFound",
    });
  }
  if (
    (await ctx.store.getCredentialByName(scopeKind, scopeRef, name)) !== null
  ) {
    return fail({
      kind: "conflict",
      message: `credential "${name}" already exists in this scope`,
      code: "credentials.alreadyExists",
      params: { name },
    });
  }
  const id = newId("cred", 6);
  const createdAt = now(ctx);
  const auditWorkspaceId = await credentialWorkspaceId(ctx, {
    scopeKind,
    scopeRef,
  });
  const labels =
    req.allowedWorkerLabels !== undefined && req.allowedWorkerLabels.length > 0
      ? req.allowedWorkerLabels
      : null;
  if ("providerRef" in req) {
    // External provider: nothing is stored in FlowWright — only the reference.
    await ctx.store.createCredential({
      id,
      name,
      type,
      scopeKind,
      scopeRef,
      provider: req.provider,
      valueEnc: null,
      providerRef: req.providerRef,
      allowedWorkerLabels: labels,
      createdAt,
    });
    await recordAudit(
      ctx,
      "credential.create",
      id,
      {
        name,
        type,
        scope: credentialScopeLabel({ scopeKind, scopeRef }),
        provider: req.provider,
        ...(labels ? { allowedWorkerLabels: labels } : {}),
      },
      auditWorkspaceId
    );
  } else {
    // Built-in store: serialize the typed value (raw string, or JSON for
    // multi-field types) and encrypt before it touches the store.
    const plaintext = credentialPlaintext(req);
    await ctx.store.createCredential({
      id,
      name,
      type,
      scopeKind,
      scopeRef,
      provider: "builtin",
      valueEnc: encryptSecret(ctx.secretKey!, plaintext),
      allowedWorkerLabels: labels,
      createdAt,
    });
    await recordAudit(
      ctx,
      "credential.create",
      id,
      {
        name,
        type,
        scope: credentialScopeLabel({ scopeKind, scopeRef }),
        provider: "builtin",
        ...(labels ? { allowedWorkerLabels: labels } : {}),
      },
      auditWorkspaceId
    ); // never the value
  }
  const created = await ctx.store.getCredential(id);
  return ok(
    created
      ? toCredentialDto(created)
      : {
          id,
          name,
          type,
          scopeKind,
          scopeRef,
          provider: "builtin",
          allowedWorkerLabels: labels,
          createdAt,
          updatedAt: createdAt,
          lastUsedAt: null,
        }
  );
}

/** Restrict (or unrestrict) which worker labels may use a credential. */
export async function setCredentialWorkerLabels(
  ctx: ServiceContext,
  id: string,
  body: unknown
): Promise<ServiceResult<CredentialDto>> {
  const cred = await ctx.store.getCredential(id);
  if (cred === null)
    return fail({
      kind: "not_found",
      message: "credential not found",
      code: "credentials.notFound",
    });
  const parsed = parseCredentialWorkerLabelsRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const labels = parsed.value.allowedWorkerLabels ?? null;
  const normalized = labels !== null && labels.length > 0 ? labels : null;
  await ctx.store.setCredentialWorkerLabels(id, normalized, now(ctx));
  await recordAudit(
    ctx,
    "credential.scope.update",
    id,
    {
      name: cred.name,
      scope: credentialScopeLabel(cred),
      allowedWorkerLabels: normalized,
    },
    await credentialWorkspaceId(ctx, cred)
  );
  const updated = await ctx.store.getCredential(id);
  return ok(
    updated
      ? toCredentialDto(updated)
      : toCredentialDto({ ...cred, allowedWorkerLabels: normalized })
  );
}

export async function deleteCredential(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<{ deleted: boolean }>> {
  const cred = await ctx.store.getCredential(id);
  const deleted = await ctx.store.deleteCredential(id);
  if (deleted && cred !== null)
    await recordAudit(
      ctx,
      "credential.delete",
      id,
      { name: cred.name, type: cred.type, scope: credentialScopeLabel(cred) },
      await credentialWorkspaceId(ctx, cred)
    );
  return ok({ deleted });
}

/** Replace a credential's value (rotation), keeping its stable id. */
export async function rotateCredential(
  ctx: ServiceContext,
  id: string,
  body: unknown
): Promise<ServiceResult<CredentialDto>> {
  if (ctx.secretKey === undefined)
    return fail({
      kind: "conflict",
      message: "credentials are not configured (set FW_SECRET_KEY)",
      code: "credentials.notConfigured",
    });
  const cred = await ctx.store.getCredential(id);
  if (cred === null)
    return fail({
      kind: "not_found",
      message: "credential not found",
      code: "credentials.notFound",
    });
  const parsed = parseRotateCredentialRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  if (parsed.value.type !== cred.type)
    return fail({
      kind: "invalid",
      message: `cannot change credential type (stored type is "${cred.type}")`,
      code: "credentials.typeMismatch",
      params: { type: cred.type },
    });
  const at = now(ctx);
  await ctx.store.updateCredentialValue(
    id,
    encryptSecret(ctx.secretKey, credentialPlaintext(parsed.value)),
    at
  );
  await recordAudit(
    ctx,
    "credential.rotate",
    id,
    { name: cred.name, type: cred.type, scope: credentialScopeLabel(cred) },
    await credentialWorkspaceId(ctx, cred)
  ); // never the value
  const updated = await ctx.store.getCredential(id);
  return ok(
    updated
      ? toCredentialDto(updated)
      : toCredentialDto({ ...cred, updatedAt: at, lastRotatedAt: at })
  );
}

/**
 * Full operability view for one credential: metadata + dependents (the
 * projects/stages that have used it, derived from `credential.use` audit) + the
 * credential's complete audit trail. Never exposes the value.
 */
export async function getCredentialDetail(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<CredentialDetailDto>> {
  const cred = await ctx.store.getCredential(id);
  if (cred === null)
    return fail({
      kind: "not_found",
      message: "credential not found",
      code: "credentials.notFound",
    });
  const audit = await ctx.store.listAudit({ target: id });
  const byProject = new Map<
    string,
    { stages: Set<string>; lastUsedAt: number }
  >();
  for (const e of audit) {
    if (e.action !== "credential.use") continue;
    const d = e.details;
    if (d === null || typeof d !== "object") continue;
    const rec = d as Record<string, unknown>;
    const projectId =
      typeof rec["projectId"] === "string" ? rec["projectId"] : null;
    if (projectId === null) continue;
    const entry = byProject.get(projectId) ?? {
      stages: new Set<string>(),
      lastUsedAt: 0,
    };
    if (typeof rec["stageId"] === "string") entry.stages.add(rec["stageId"]);
    entry.lastUsedAt = Math.max(entry.lastUsedAt, e.at);
    byProject.set(projectId, entry);
  }
  const dependents = (
    await Promise.all(
      [...byProject.entries()].map(async ([projectId, v]) => ({
        projectId,
        projectName: (await ctx.store.getProject(projectId))?.name ?? null,
        stages: [...v.stages].sort(),
        lastUsedAt: v.lastUsedAt,
      }))
    )
  ).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  return ok({ credential: toCredentialDto(cred), dependents, audit });
}

/**
 * Re-encrypt all built-in stored credentials from the active
 * root key to `newKey`. After this returns the stored blobs are encrypted
 * under `newKey`; the operator must swap `FW_SECRET_KEY` and restart. Undecryptable
 * blobs are reported, not fatal.
 */
export async function reencryptStoredCredentials(
  ctx: ServiceContext,
  newKey: Buffer
): Promise<ServiceResult<KeyRotationReport>> {
  if (ctx.secretKey === undefined)
    return fail({
      kind: "conflict",
      message: "credentials are not configured (set FW_SECRET_KEY)",
      code: "credentials.notConfigured",
    });
  const report = await reencryptAll(ctx.store, ctx.secretKey, newKey);
  await recordAudit(ctx, "credential.key_rotate", "*", {
    credentialsRotated: report.credentials.rotated,
    credentialFailures: report.credentials.failed.length,
    mfaRotated: report.mfa.rotated,
  });
  return ok(report);
}

/** Validate + policy-gate an uploaded plan (shared by the upload controller). */
export function validatePlan(
  ctx: ServiceContext,
  planInput: unknown
): ServiceResult<ExecutionPlan> {
  const validation = validateExecutionPlan(planInput);
  if (!validation.ok)
    return fail({
      kind: "invalid",
      message: "invalid plan",
      code: "runs.invalidPlan",
      details: validation.errors,
    });
  const policyResult = evaluatePolicy(validation.plan, ctx.policy ?? {});
  if (!policyResult.ok)
    return fail({
      kind: "forbidden",
      message: "policy violation",
      code: "runs.policyViolation",
      violations: policyResult.violations,
    });
  return ok(validation.plan as ExecutionPlan);
}

// --- internals -------------------------------------------------------------

function runPlanInBackground(
  ctx: ServiceContext,
  plan: ExecutionPlan,
  runId: string,
  triggeredBy: string
): void {
  const history = createHistorySubscriber({
    store: ctx.store,
    logsDir: ctx.logsRoot,
    genId: () => runId,
    triggeredBy,
  });
  const eventLog = createEventLogSubscriber({ store: ctx.store, runId });
  const executor = ctx.executor ?? new LocalShellExecutor();
  void runPlan(plan, {
    cwd: ctx.cwd ?? ".",
    env: ctx.env,
    executor,
    emit: (e) => {
      history(e);
      eventLog(e);
    },
  }).catch(async () => {
    try {
      await ctx.store.finishRun(runId, {
        status: "failed",
        exitCode: 1,
        finishedAt: now(ctx),
        durationMs: 0,
      });
    } catch {
      /* store closed during shutdown */
    }
  });
}
