/**
 * Workspace-scoped runs index. `GET /api/workspaces:id/runs`
 * returns only runs the caller can see in that workspace, paginated and
 * filterable. Run detail/events/logs/etc. reuse the membership-authorized
 * `/api/runs/:id` endpoints, so the canonical web URL carries workspace context
 * without duplicating every run sub-route here.
 */
import { Controller, Get, Inject, Param, Query, UnauthorizedException } from "@nestjs/common";
import { listWorkspaceRuns, searchWorkspaceRuns, userActor, type Principal, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { CurrentPrincipal } from "../auth/principal.js";
import { RequirePermission } from "../auth/require-permission.js";

@Controller("api/workspaces/:workspaceId/runs")
@RequirePermission("workspace:read")
export class WorkspaceRunsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  @Get("search")
  async search(
    @Param("workspaceId") workspaceId: string,
    @Query("q") q: string | undefined,
    @Query("limit") limit: string | undefined,
    @CurrentPrincipal() principal: Principal | null,
  ): Promise<unknown> {
    return unwrap(await searchWorkspaceRuns(this.ctx, userActor(requirePrincipal(principal)), workspaceId, q ?? "", limit !== undefined ? Number(limit) : undefined));
  }

  @Get()
  async list(
    @Param("workspaceId") workspaceId: string,
    @Query("cursor") cursor: string | undefined,
    @Query("limit") limit: string | undefined,
    @Query("projectId") projectId: string | undefined,
    @Query("status") status: string | undefined,
    @Query("branch") branch: string | undefined,
    @Query("changeNumber") changeNumber: string | undefined,
    @Query("trigger") trigger: string | undefined,
    @Query("from") from: string | undefined,
    @Query("to") to: string | undefined,
    @CurrentPrincipal() principal: Principal | null,
  ): Promise<unknown> {
    return unwrap(await listWorkspaceRuns(this.ctx, userActor(requirePrincipal(principal)), workspaceId, {
      ...(cursor !== undefined ? { cursor } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(changeNumber !== undefined ? { changeNumber: Number(changeNumber) } : {}),
      ...(trigger !== undefined ? { trigger } : {}),
      ...(from !== undefined ? { from: Number(from) } : {}),
      ...(to !== undefined ? { to: Number(to) } : {}),
    }));
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
