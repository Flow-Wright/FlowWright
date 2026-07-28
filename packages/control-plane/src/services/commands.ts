// --- commands --------------------------------------------------------------
import { newId } from "../ids.js";
import {
  evaluatePolicy,
  validateExecutionPlan,
  validateProjectRouting,
  type ExecutionPlan,
} from "@flowwright/core";
import {
  DEFAULT_WORKSPACE_ID,
  slugifyName,
  type ProjectRow,
  type ProjectConfig,
  type ProjectConfigVersionRow,
} from "@flowwright/runtime";
import {
  parseCreateProjectRequest,
  type CancelResultDto,
  type ProjectDetailDto,
  type ProjectDto,
} from "@flowwright/api-contract";
import { validateCron } from "../cron.js";
import { runProject } from "../projects.js";
import { runPlanInBackground } from "./internals.js";
import {
  fail,
  now,
  ok,
  recordAudit,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "./kernel.js";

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
  const blocked = await projectRunBlocked(ctx, project);
  if (blocked !== null) return fail(blocked);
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

/**
 * Why a project may not start a run right now, or null.
 *
 * Archiving is advertised as stopping a project, and for a long time it only
 * stopped the scheduler: the manual trigger checked the workspace and never the
 * project, so an archived project still ran on demand. One definition, called
 * from every path that starts a run.
 */
export async function projectRunBlocked(ctx: ServiceContext, project: ProjectRow): Promise<ServiceError | null> {
  if (project.archived)
    return { kind: "conflict", message: "project is archived", code: "runs.projectArchived" };
  const workspace = await ctx.store.getWorkspace(project.workspaceId);
  if (workspace === null || workspace.archived)
    return { kind: "conflict", message: "workspace is archived", code: "runs.workspaceArchived" };
  return null;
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
  const blocked = await projectRunBlocked(ctx, project);
  if (blocked !== null) return fail(blocked);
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
