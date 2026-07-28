/**
 * Project routes on the Nest host: reads, create/update/delete/archive, and
 * project triggers. Each mutation declares its permission via
 * `@RequirePermission` and threads the caller's audit actor into the
 * `ServiceContext`.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req, Res, UnauthorizedException, UseInterceptors } from "@nestjs/common";
import type { CallHandler, ExecutionContext, NestInterceptor } from "@nestjs/common";
import type { Observable } from "rxjs";
import type { FastifyReply, FastifyRequest } from "fastify";
import { DEFAULT_WORKSPACE_ID } from "@flowwright/runtime";
import {
  createProject,
  deleteProject,
  getProjectDetail,
  ingestProjectRun,
  listProjects,
  setProjectArchived,
  updateProject,
  authorizeProjectAction,
  authorizeWorkspaceAction,
  userActor,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { reqLog } from "../common/request-log.js";
import { RequirePermission } from "../auth/require-permission.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

class LegacyProjectsDeprecationInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const reply = context.switchToHttp().getResponse<FastifyReply>();
    reply.header("deprecation", "true");
    reply.header("link", '</api/workspaces/{workspaceId}/projects>; rel="successor-version"');
    return next.handle();
  }
}

@Controller("api/projects")
@UseInterceptors(LegacyProjectsDeprecationInterceptor)
export class ProjectsController {
  constructor(
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
  ) {}

  /** Per-request context carrying the caller's audit actor. */
  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  async list(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return await listProjects(this.ctx, requirePrincipal(principal));
  }

  @Get(":id")
  async detail(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await getProjectDetail(this.ctx, id, requirePrincipal(principal)));
  }

  @Post()
  @RequirePermission("workspace:read")
  async create(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const workspaceId = typeof body === "object" && body !== null && typeof (body as { workspaceId?: unknown }).workspaceId === "string" ? (body as { workspaceId: string }).workspaceId : DEFAULT_WORKSPACE_ID;
    unwrap(await authorizeWorkspaceAction(this.ctx, userActor(requirePrincipal(principal)), workspaceId, "createProject"));
    return unwrap(await createProject(this.as(principal), body));
  }

  @Patch(":id")
  @RequirePermission("workspace:read")
  async update(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeProjectAction(this.ctx, userActor(requirePrincipal(principal)), id, "updateProject"));
    return unwrap(await updateProject(this.as(principal), id, body));
  }

  @Delete(":id")
  @RequirePermission("workspace:read")
  async remove(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeProjectAction(this.ctx, userActor(requirePrincipal(principal)), id, "deleteProject"));
    return unwrap(await deleteProject(this.as(principal), id));
  }

  @Post(":id/archive")
  @HttpCode(200)
  @RequirePermission("workspace:read")
  async archive(@Param("id") id: string, @Body() body: { archived?: unknown } | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeProjectAction(this.ctx, userActor(requirePrincipal(principal)), id, "updateProject"));
    const archived = typeof body?.archived === "boolean" ? body.archived : true;
    return unwrap(await setProjectArchived(this.as(principal), id, archived));
  }

  /** Trigger a run of a stored project (enqueue or inline; sync or live SSE). */
  @Post(":id/run")
  @RequirePermission("workspace:read")
  async run(@Param("id") id: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<void> {
    const authorized = unwrap(await authorizeProjectAction(this.ctx, userActor(requirePrincipal(principal)), id, "triggerRun"));
    const project = authorized.project;
    reply.hijack();
    await ingestProjectRun(req.raw, reply.raw, { ctx: this.as(principal), logger: reqLog(req.raw) }, project);
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
