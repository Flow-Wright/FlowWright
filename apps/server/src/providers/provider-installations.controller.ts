import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Query, UnauthorizedException } from "@nestjs/common";
import {
  beginInstall,
  connectInstallation,
  disconnectInstallation,
  getInstallation,
  listInstallationRepositories,
  listProviders,
  listWorkspaceInstallations,
  listWorkspaceRepositoryLinks,
  rescanInstallation,
  resyncInstallationMembers,
  setInstallationScan,
  syncInstallation,
  userActor,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";
import { RequirePermission } from "../auth/require-permission.js";

/**
 * Workspace source-control integrations. Authentication is
 * proven by the class-level `workspace:read`; per-workspace authorization
 * (membership for reads, `manageIntegrations` for mutations) happens in the
 * service via the workspace-role matrix.
 */
@Controller("api/workspaces/:workspaceId")
@RequirePermission("workspace:read")
export class ProviderInstallationsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get("providers")
  async providers(@Param("workspaceId") workspaceId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await listProviders(this.ctx, userActor(p), workspaceId));
  }

  @Get("provider-installations")
  async list(@Param("workspaceId") workspaceId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await listWorkspaceInstallations(this.ctx, userActor(p), workspaceId));
  }

  // multiple app configurations: the `:configId` path segment selects the app config to
  // install (defaults to the provider name for the single/default app).
  @Post("providers/:configId/install")
  async install(@Param("workspaceId") workspaceId: string, @Param("configId") configId: string, @Body() body: { providerInstallationId?: unknown; baseUrl?: unknown; autoScan?: unknown; pipelinePath?: unknown; branchFilter?: unknown } | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    const providerInstallationId = typeof body?.providerInstallationId === "string" ? body.providerInstallationId : "";
    const baseUrl = typeof body?.baseUrl === "string" ? body.baseUrl : null;
    const onboard = onboardOptions(body, p.id);
    return unwrap(await connectInstallation(this.as(p), userActor(p), workspaceId, configId, { providerInstallationId, baseUrl }, onboard));
  }

  @Post("providers/:configId/install-url")
  async installUrl(@Param("workspaceId") workspaceId: string, @Param("configId") configId: string, @Body() body: { autoScan?: unknown; pipelinePath?: unknown; branchFilter?: unknown } | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    const onboard = onboardOptions(body, p.id);
    return unwrap(await beginInstall(this.as(p), userActor(p), workspaceId, configId, onboard !== undefined ? { autoScan: true, ...(onboard.pipelinePath !== undefined ? { pipelinePath: onboard.pipelinePath } : {}), ...(onboard.branchFilter !== undefined ? { branchFilter: onboard.branchFilter } : {}) } : undefined));
  }

  @Post("provider-installations/:installationId/rescan")
  @HttpCode(200)
  async rescan(@Param("workspaceId") workspaceId: string, @Param("installationId") installationId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await rescanInstallation(this.as(p), userActor(p), workspaceId, installationId));
  }

  @Post("provider-installations/:installationId/sync-members")
  @HttpCode(200)
  async syncMembers(@Param("workspaceId") workspaceId: string, @Param("installationId") installationId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await resyncInstallationMembers(this.as(p), userActor(p), workspaceId, installationId));
  }

  @Put("provider-installations/:installationId/scan")
  async scanConfig(@Param("workspaceId") workspaceId: string, @Param("installationId") installationId: string, @Body() body: { autoScanEnabled?: unknown; pipelinePath?: unknown; branchFilter?: unknown; discoverPullRequests?: unknown; syncMembers?: unknown } | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await setInstallationScan(this.as(p), userActor(p), workspaceId, installationId, {
      autoScanEnabled: body?.autoScanEnabled === true,
      pipelinePath: typeof body?.pipelinePath === "string" && body.pipelinePath.trim() !== "" ? body.pipelinePath.trim() : null,
      ...(body?.branchFilter !== undefined
        ? { branchFilter: typeof body.branchFilter === "string" && body.branchFilter.trim() !== "" ? body.branchFilter.trim() : null }
        : {}),
      ...(body?.discoverPullRequests !== undefined ? { discoverPullRequests: body.discoverPullRequests === true } : {}),
      ...(body?.syncMembers !== undefined ? { syncMembers: body.syncMembers === true } : {}),
    }));
  }

  @Get("provider-installations/:installationId")
  async detail(@Param("workspaceId") workspaceId: string, @Param("installationId") installationId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await getInstallation(this.ctx, userActor(p), workspaceId, installationId));
  }

  @Post("provider-installations/:installationId/sync")
  @HttpCode(200)
  async sync(@Param("workspaceId") workspaceId: string, @Param("installationId") installationId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await syncInstallation(this.as(p), userActor(p), workspaceId, installationId));
  }

  @Delete("provider-installations/:installationId")
  async remove(@Param("workspaceId") workspaceId: string, @Param("installationId") installationId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await disconnectInstallation(this.as(p), userActor(p), workspaceId, installationId));
  }

  @Get("repository-links")
  async repositoryLinks(@Param("workspaceId") workspaceId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await listWorkspaceRepositoryLinks(this.ctx, userActor(p), workspaceId));
  }

  @Get("provider-installations/:installationId/repositories")
  async repositories(
    @Param("workspaceId") workspaceId: string,
    @Param("installationId") installationId: string,
    @Query("cursor") cursor: string | undefined,
    @Query("limit") limit: string | undefined,
    @Query("query") query: string | undefined,
    @CurrentPrincipal() principal: Principal | null,
  ): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(
      await listInstallationRepositories(this.ctx, userActor(p), workspaceId, installationId, {
        ...(cursor !== undefined ? { cursor } : {}),
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
        ...(query !== undefined ? { query } : {}),
      }),
    );
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}

/** Parse the auto-onboarding intent from a connect request body. Returns
 * undefined when auto-scan is not requested; otherwise the scan config + grant user. */
function onboardOptions(body: { autoScan?: unknown; pipelinePath?: unknown; branchFilter?: unknown } | undefined, grantUserId: string): { autoScan: true; grantUserId: string; pipelinePath?: string; branchFilter?: string } | undefined {
  if (body?.autoScan !== true) return undefined;
  const pipelinePath = typeof body.pipelinePath === "string" && body.pipelinePath.trim() !== "" ? body.pipelinePath.trim() : undefined;
  const branchFilter = typeof body.branchFilter === "string" && body.branchFilter.trim() !== "" ? body.branchFilter.trim() : undefined;
  return { autoScan: true, grantUserId, ...(pipelinePath !== undefined ? { pipelinePath } : {}), ...(branchFilter !== undefined ? { branchFilter } : {}) };
}
