import { Body, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, Patch, Post, Query, Req, Res, UnauthorizedException } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  archiveWorkspaceProject,
  authorizeProjectAction,
  buildRunDetail,
  createWorkspaceProject,
  deleteWorkspaceProject,
  getWorkspaceProjectDetail,
  ingestProjectRun,
  listWorkers,
  listWorkspaceProjectBranches,
  listWorkspaceProjectRepoBranches,
  listWorkspaceProjectConfigVersions,
  listWorkspaceProjects,
  logStoreOf,
  restoreWorkspaceProjectConfigVersion,
  updateWorkspaceProject,
  userActor,
  validateWorkspaceProject,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";
import { RequirePermission } from "../auth/require-permission.js";
import { reqLog } from "../common/request-log.js";

@Controller("api/workspaces/:workspaceId/projects")
@RequirePermission("workspace:read")
export class WorkspaceProjectsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  async list(
    @Param("workspaceId") workspaceId: string,
    @Query("cursor") cursor: string | undefined,
    @Query("limit") limit: string | undefined,
    @Query("query") query: string | undefined,
    @Query("archived") archived: string | undefined,
    @CurrentPrincipal() principal: Principal | null,
  ): Promise<unknown> {
    const archiveFilter = archived === undefined ? undefined : archived === "true" ? true : archived === "false" ? false : undefined;
    return unwrap(await listWorkspaceProjects(this.ctx, userActor(requirePrincipal(principal)), workspaceId, {
      ...(cursor !== undefined ? { cursor } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(archiveFilter !== undefined ? { archived: archiveFilter } : {}),
    }));
  }

  @Post()
  async create(@Param("workspaceId") workspaceId: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await createWorkspaceProject(this.as(p), userActor(p), workspaceId, body));
  }

  @Get(":projectId")
  async detail(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await getWorkspaceProjectDetail(this.ctx, userActor(requirePrincipal(principal)), workspaceId, projectId));
  }

  @Get(":projectId/branches")
  async branches(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await listWorkspaceProjectBranches(this.ctx, userActor(requirePrincipal(principal)), workspaceId, projectId));
  }

  @Get(":projectId/repo-branches")
  async repoBranches(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await listWorkspaceProjectRepoBranches(this.ctx, userActor(requirePrincipal(principal)), workspaceId, projectId));
  }

  @Patch(":projectId")
  async update(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await updateWorkspaceProject(this.as(p), userActor(p), workspaceId, projectId, body));
  }

  @Delete(":projectId")
  async remove(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await deleteWorkspaceProject(this.as(p), userActor(p), workspaceId, projectId));
  }

  @Post(":projectId/archive")
  @HttpCode(200)
  async archive(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @Body() body: { archived?: unknown } | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await archiveWorkspaceProject(this.as(p), userActor(p), workspaceId, projectId, typeof body?.archived === "boolean" ? body.archived : true));
  }

  @Post(":projectId/validate")
  @HttpCode(200)
  async validate(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await validateWorkspaceProject(this.as(p), userActor(p), workspaceId, projectId));
  }

  @Get(":projectId/config-versions")
  async configVersions(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @Query("limit") limit: string | undefined, @Query("before") before: string | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await listWorkspaceProjectConfigVersions(this.ctx, userActor(requirePrincipal(principal)), workspaceId, projectId, {
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
      ...(before !== undefined ? { before: Number(before) } : {}),
    }));
  }

  @Post(":projectId/config-versions/:seq/restore")
  @HttpCode(200)
  async restoreConfigVersion(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @Param("seq") seq: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await restoreWorkspaceProjectConfigVersion(this.as(p), userActor(p), workspaceId, projectId, Number(seq)));
  }

  @Get(":projectId/runs/:number")
  async runByNumber(
    @Param("workspaceId") workspaceId: string,
    @Param("projectId") projectId: string,
    @Param("number") number: string,
    @CurrentPrincipal() principal: Principal | null,
  ): Promise<unknown> {
    // Resolve the project (slug-or-id) + per-project run number → the run, then
    // reuse the same detail builder as the id-keyed route.
    const authorized = unwrap(await authorizeProjectAction(this.ctx, userActor(requirePrincipal(principal)), projectId, "read", workspaceId));
    const runNumber = Number(number);
    const run = Number.isInteger(runNumber) ? await this.ctx.store.getRunByProjectNumber(authorized.project.id, runNumber) : null;
    if (run === null) throw new NotFoundException({ error: "run not found" });
    const detail = await buildRunDetail(this.ctx.store, this.ctx.logsRoot, run.id, { workers: await listWorkers(this.ctx) }, logStoreOf(this.ctx));
    if (detail === null) throw new NotFoundException({ error: "run not found" });
    return detail;
  }

  @Post(":projectId/run")
  async run(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @Body() body: unknown, @Req() req: FastifyRequest, @Res() reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<void> {
    const p = requirePrincipal(principal);
    const authorized = unwrap(await authorizeProjectAction(this.ctx, userActor(p), projectId, "triggerRun", workspaceId));
    reply.hijack();
    await ingestProjectRun(req.raw, reply.raw, { ctx: this.as(p), logger: reqLog(req.raw) }, authorized.project, body);
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
