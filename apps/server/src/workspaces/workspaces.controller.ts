/**
 * Workspace routes on the Nest host: list/create/read/update and
 * member management. Reads are gated by `workspace:read` (any authenticated
 * caller) and scoped to the principal's memberships in the service layer; create
 * needs `workspace:create` (instance admin). Per-workspace admin authorization
 * (update, members) is enforced inside the services against the principal.
 */
import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Query, UnauthorizedException } from "@nestjs/common";
import {
  addWorkspaceMember,
  createWorkspace,
  createWorkspaceCredential,
  createWorkspaceServiceAccount,
  deleteWorkspaceCredential,
  deleteWorkspaceServiceAccount,
  listWorkspaceServiceAccounts,
  rotateWorkspaceServiceAccountToken,
  getWorkspace,
  getWorkspaceUsage,
  workspaceMetricsSummary,
  listWorkspaceAudit,
  listWorkspaceCredentials,
  listWorkspaceMembers,
  listWorkspaces,
  removeWorkspaceMember,
  setWorkspaceMemberRole,
  updateWorkspace,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/workspaces")
export class WorkspacesController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  @RequirePermission("workspace:read")
  async list(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return await listWorkspaces(this.as(principal), require(principal));
  }

  @Post()
  @RequirePermission("workspace:create")
  async create(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createWorkspace(this.as(principal), require(principal), body));
  }

  @Get(":id")
  @RequirePermission("workspace:read")
  async detail(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await getWorkspace(this.as(principal), require(principal), id));
  }

  @Patch(":id")
  @RequirePermission("workspace:read")
  async update(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await updateWorkspace(this.as(principal), require(principal), id, body));
  }

  @Get(":id/members")
  @RequirePermission("workspace:read")
  async members(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await listWorkspaceMembers(this.as(principal), require(principal), id));
  }

  @Post(":id/members")
  @RequireStepUp()
  @RequirePermission("workspace:read")
  async addMember(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await addWorkspaceMember(this.as(principal), require(principal), id, body));
  }

  @Patch(":id/members/:userId")
  @RequireStepUp()
  @RequirePermission("workspace:read")
  async setMemberRole(
    @Param("id") id: string,
    @Param("userId") userId: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal | null,
  ): Promise<unknown> {
    return unwrap(await setWorkspaceMemberRole(this.as(principal), require(principal), id, userId, body));
  }

  @Delete(":id/members/:userId")
  @RequireStepUp()
  @RequirePermission("workspace:read")
  async removeMember(@Param("id") id: string, @Param("userId") userId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await removeWorkspaceMember(this.as(principal), require(principal), id, userId));
  }

  // Workspace-scoped service accounts: token-only automation identities confined
  // to this one workspace. Managed by a workspace admin (manageMembers), no
  // instance-admin rights needed.
  @Get(":id/service-accounts")
  @RequirePermission("workspace:read")
  async serviceAccounts(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await listWorkspaceServiceAccounts(this.as(principal), require(principal), id));
  }

  @Post(":id/service-accounts")
  @RequireStepUp()
  @RequirePermission("workspace:read")
  async createServiceAccount(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createWorkspaceServiceAccount(this.as(principal), require(principal), id, body));
  }

  @Post(":id/service-accounts/:userId/token")
  @RequireStepUp()
  @RequirePermission("workspace:read")
  async rotateServiceAccountToken(@Param("id") id: string, @Param("userId") userId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await rotateWorkspaceServiceAccountToken(this.as(principal), require(principal), id, userId));
  }

  @Delete(":id/service-accounts/:userId")
  @RequireStepUp()
  @RequirePermission("workspace:read")
  async deleteServiceAccount(@Param("id") id: string, @Param("userId") userId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteWorkspaceServiceAccount(this.as(principal), require(principal), id, userId));
  }

  // Workspace-scoped credentials are authorized by workspace role, not the
  // instance-wide credential permission.
  @Get(":id/credentials")
  @RequirePermission("workspace:read")
  async credentials(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await listWorkspaceCredentials(this.as(principal), require(principal), id));
  }

  @Post(":id/credentials")
  @RequireStepUp()
  @RequirePermission("workspace:read")
  async createCredential(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createWorkspaceCredential(this.as(principal), require(principal), id, body));
  }

  @Delete(":id/credentials/:credentialId")
  @RequireStepUp()
  @RequirePermission("workspace:read")
  async deleteCredential(@Param("id") id: string, @Param("credentialId") credentialId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteWorkspaceCredential(this.as(principal), require(principal), id, credentialId));
  }

  @Get(":id/audit")
  @RequirePermission("workspace:read")
  async audit(@Param("id") id: string, @Query("limit") limit: string | undefined, @Query("before") before: string | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(
      await listWorkspaceAudit(this.as(principal), require(principal), id, {
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
        ...(before !== undefined ? { before: Number(before) } : {}),
      })
    );
  }

  @Get(":id/usage")
  @RequirePermission("workspace:read")
  async usage(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await getWorkspaceUsage(this.as(principal), require(principal), id));
  }

  @Get(":id/metrics/summary")
  @RequirePermission("workspace:read")
  async metrics(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await workspaceMetricsSummary(this.as(principal), require(principal), id));
  }
}

/** Workspace routes always run behind the auth guard (a `workspace:*` permission),
 * so a principal is present; this narrows the type and is a defensive fallback. */
function require(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
