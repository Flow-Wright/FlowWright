import { parseWorkspaceProjectRequest, type PageDto, type ProjectBranchDto, type ProjectDetailDto, type ProjectWithStatusDto, type RepoBranchesDto, type WorkspaceProjectRequest } from "@flowwright/api-contract";
import {
  createProject,
  deleteProject,
  listProjectConfigVersions,
  restoreProjectConfigVersion,
  setProjectArchived,
  successRate,
  SUCCESS_RATE_WINDOW,
  updateProject,
  validateProject,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "./services/index.js";
import { ok, fail } from "./services/index.js";
import { authorizeProjectAction, authorizeWorkspaceAction, type ResourceActor } from "./workspace-access.js";
import { resolveInstallationAuth } from "./source-control/installation-auth.js";
import { encodeCursor, decodeCursor } from "./cursor.js";


function decodeOffset(cursor: string | undefined): number | null {
  if (cursor === undefined || cursor === "") return 0;
  const payload = decodeCursor(cursor);
  if (payload === null) return null;
  const value = Number(payload);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

export async function listWorkspaceProjects(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  opts: { cursor?: string; limit?: number; query?: string; archived?: boolean } = {},
): Promise<ServiceResult<PageDto<ProjectWithStatusDto>>> {
  const access = await authorizeWorkspaceAction(ctx, actor, workspaceId, "read");
  if (!access.ok) return access;
  const offset = decodeOffset(opts.cursor);
  if (offset === null) return fail({ kind: "invalid", message: "invalid project cursor" });
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 100);
  const projects = await ctx.store.listWorkspaceProjects(workspaceId, { ...(opts.query !== undefined ? { query: opts.query } : {}), ...(opts.archived !== undefined ? { archived: opts.archived } : {}), limit: limit + 1, offset });
  const page = projects.slice(0, limit);
  const items = await Promise.all(page.map(async (project) => {
    const recent = await ctx.store.listProjectRuns(project.id, SUCCESS_RATE_WINDOW);
    const last = recent[0] ?? null;
    return { ...project, lastRun: last ? { id: last.id, status: last.status, finishedAt: last.finishedAt } : null, successRate: successRate(recent) };
  }));
  return ok({ items, nextCursor: projects.length > limit ? encodeCursor(String(offset + limit)) : null });
}

export async function createWorkspaceProject(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, body: unknown): Promise<ServiceResult<ProjectWithStatusDto>> {
  const access = await authorizeWorkspaceAction(ctx, actor, workspaceId, "createProject");
  if (!access.ok) return access;
  const parsed = parseWorkspaceProjectRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const created = await createProject(ctx, { ...parsed.value, workspaceId });
  return created.ok ? ok({ ...created.value, lastRun: null, successRate: null }) : created;
}

export async function getWorkspaceProjectDetail(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string): Promise<ServiceResult<ProjectDetailDto>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "read", workspaceId);
  if (!authorized.ok) return authorized;
  return ok({ project: authorized.value.project, runs: await ctx.store.listProjectRuns(projectId, 50) });
}

export async function listWorkspaceProjectBranches(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string): Promise<ServiceResult<ProjectBranchDto[]>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "read", workspaceId);
  if (!authorized.ok) return authorized;
  const refs = await ctx.store.listProjectRefs(projectId);
  return ok(refs.map((r) => ({
    ref: r.ref,
    kind: r.kind,
    branch: r.branch,
    changeNumber: r.changeNumber,
    total: r.total,
    lastRun: { id: r.lastRunId, status: r.lastStatus, finishedAt: r.lastFinishedAt },
    lastStartedAt: r.lastStartedAt,
  })));
}

/** The repository's real branches (via the SCM provider) for the run-against-branch picker.
 * Fail-soft: a manual/non-SCM project or an unreachable provider yields an empty list (the UI
 * still lets the user run the default). */
export async function listWorkspaceProjectRepoBranches(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string): Promise<ServiceResult<RepoBranchesDto>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "read", workspaceId);
  if (!authorized.ok) return authorized;
  const project = authorized.value.project;
  const link = await ctx.store.getProjectRepositoryLink(projectId);
  if (link === null) return ok({ defaultBranch: project.branch, branches: [] });
  const installation = await ctx.store.getProviderInstallation(link.installationId);
  const repo = await ctx.store.getProviderRepository(link.installationId, link.providerRepositoryId);
  const defaultBranch = repo?.defaultBranch ?? project.branch;
  const registry = ctx.providerRegistry;
  if (installation === null || registry === undefined || !registry.has(installation.configId)) return ok({ defaultBranch, branches: [] });
  let names: string[] = [];
  try {
    const adapter = registry.get(installation.configId);
    const auth = await resolveInstallationAuth(ctx, installation);
    names = (await adapter.listBranches(installation.providerInstallationId, installation.baseUrl, link.providerRepositoryId, auth)).map((b) => b.name);
  } catch {
    names = []; // provider blip — the dialog still works with the default
  }
  // Default branch first, then the rest alphabetically; deduped.
  const rest = [...new Set(names)].filter((n) => n !== defaultBranch).sort((a, b) => a.localeCompare(b));
  const branches = defaultBranch !== null && names.includes(defaultBranch) ? [defaultBranch, ...rest] : rest;
  return ok({ defaultBranch, branches });
}

export async function updateWorkspaceProject(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string, body: unknown): Promise<ServiceResult<unknown>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "updateProject", workspaceId);
  if (!authorized.ok) return authorized;
  const parsed = parseWorkspaceProjectRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  return updateProject(ctx, projectId, parsed.value as WorkspaceProjectRequest);
}

export async function archiveWorkspaceProject(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string, archived: boolean): Promise<ServiceResult<{ archived: boolean }>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "updateProject", workspaceId);
  return authorized.ok ? setProjectArchived(ctx, projectId, archived) : authorized;
}

export async function deleteWorkspaceProject(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string): Promise<ServiceResult<{ deleted: boolean }>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "deleteProject", workspaceId);
  return authorized.ok ? deleteProject(ctx, projectId) : authorized;
}

export async function validateWorkspaceProject(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string): Promise<ServiceResult<{ runId: string; runNumber: number | null }>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "triggerRun", workspaceId);
  // `projectId` may be a slug; validate against the resolved project id.
  return authorized.ok ? validateProject(ctx, authorized.value.project.id) : authorized;
}

export async function listWorkspaceProjectConfigVersions(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string, opts?: { limit?: number; before?: number }): Promise<ServiceResult<unknown>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "read", workspaceId);
  return authorized.ok ? listProjectConfigVersions(ctx, projectId, opts) : authorized;
}

export async function restoreWorkspaceProjectConfigVersion(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, projectId: string, seq: number): Promise<ServiceResult<unknown>> {
  const authorized = await authorizeProjectAction(ctx, actor, projectId, "updateProject", workspaceId);
  return authorized.ok ? restoreProjectConfigVersion(ctx, projectId, seq) : authorized;
}
