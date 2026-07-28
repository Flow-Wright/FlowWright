import { Body, Controller, Delete, Get, Inject, Param, Post, Put, UnauthorizedException } from "@nestjs/common";
import {
  getProjectRepositoryLink,
  linkProjectRepository,
  setProjectTriggerPolicy,
  unlinkProjectRepository,
  userActor,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";
import { RequirePermission } from "../auth/require-permission.js";

/** Project ↔ provider-repository linking + trigger policy. */
@Controller("api/workspaces/:workspaceId/projects/:projectId/repository-link")
@RequirePermission("workspace:read")
export class RepositoryLinkController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  async get(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await getProjectRepositoryLink(this.ctx, userActor(p), workspaceId, projectId));
  }

  @Post()
  async link(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await linkProjectRepository(this.as(p), userActor(p), workspaceId, projectId, body));
  }

  @Delete()
  async unlink(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await unlinkProjectRepository(this.as(p), userActor(p), workspaceId, projectId));
  }

  @Put("triggers")
  async setTriggers(@Param("workspaceId") workspaceId: string, @Param("projectId") projectId: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await setProjectTriggerPolicy(this.as(p), userActor(p), workspaceId, projectId, body));
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
