/**
 * Workspace-scoped runs. The Runs index reads runs owned by one
 * workspace, authorized through workspace membership, with cursor pagination and
 * optional filters (project, status, branch, trigger, time window). Run detail
 * reuses the existing membership-authorized `/api/runs/:id` endpoints.
 */
import type { PageDto, RunSummaryDto, SearchResultDto } from "@flowwright/api-contract";
import type { RunFilters } from "@flowwright/runtime";
import { authorizeWorkspaceAction, type ResourceActor } from "./workspace-access.js";
import type { ServiceContext, ServiceError, ServiceResult } from "./services/index.js";
import { ok, fail } from "./services/index.js";
import { encodeCursor, decodeCursor } from "./cursor.js";


function decodeOffset(cursor: string | undefined): number | null {
  if (cursor === undefined || cursor === "") return 0;
  const payload = decodeCursor(cursor);
  if (payload === null) return null;
  const value = Number(payload);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

export interface WorkspaceRunsQuery {
  cursor?: string;
  limit?: number;
  projectId?: string;
  status?: string;
  branch?: string;
  changeNumber?: number;
  trigger?: string;
  from?: number;
  to?: number;
}

export async function listWorkspaceRuns(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  opts: WorkspaceRunsQuery = {},
): Promise<ServiceResult<PageDto<RunSummaryDto>>> {
  const access = await authorizeWorkspaceAction(ctx, actor, workspaceId, "read");
  if (!access.ok) return access;
  const offset = decodeOffset(opts.cursor);
  if (offset === null) return fail({ kind: "invalid", message: "invalid run cursor" });
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 100);
  const filters: RunFilters = {
    ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
    ...(opts.status !== undefined ? { status: opts.status } : {}),
    ...(opts.branch !== undefined ? { branch: opts.branch } : {}),
    ...(opts.changeNumber !== undefined ? { changeNumber: opts.changeNumber } : {}),
    ...(opts.trigger !== undefined ? { trigger: opts.trigger } : {}),
    ...(opts.from !== undefined ? { from: opts.from } : {}),
    ...(opts.to !== undefined ? { to: opts.to } : {}),
  };
  const runs = await ctx.store.listRunsByWorkspace(workspaceId, filters, { limit: limit + 1, offset });
  const items = runs.slice(0, limit) as RunSummaryDto[];
  return ok({ items, nextCursor: runs.length > limit ? encodeCursor(String(offset + limit)) : null });
}

/** Workspace-scoped run text search: matches id/pipeline/branch
 * within one workspace, authorized through membership. Backs the default
 * workspace-scoped command search. */
export async function searchWorkspaceRuns(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  query: string,
  limit?: number,
): Promise<ServiceResult<SearchResultDto>> {
  const access = await authorizeWorkspaceAction(ctx, actor, workspaceId, "read");
  if (!access.ok) return access;
  const q = query.trim();
  if (q === "") return ok({ runs: [] });
  const cap = Math.min(Math.max(1, Math.floor(limit ?? 20)), 50);
  return ok({ runs: await ctx.store.searchRunsForWorkspaces(q, [workspaceId], cap) });
}
