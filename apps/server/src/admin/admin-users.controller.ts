/**
 * Admin user management. Every route requires `users:admin`; the service
 * enforces the product rules (one-time tokens, keep
 * one admin, no self-delete, audit). The caller's principal id is threaded in so
 * "delete yourself" can be refused, and `actorOf(principal)` attributes the audit.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post } from "@nestjs/common";
import { adminResetMfa, createUser, deleteUser, listUsers, rotateUserToken, setUserRole, type Principal, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/admin/users")
export class AdminUsersController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  @RequirePermission("users:admin")
  async list(): Promise<unknown> {
    return await listUsers(this.ctx);
  }

  @Post()
  @RequireStepUp()
  @RequirePermission("users:admin")
  async create(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createUser(this.as(principal), body));
  }

  @Patch(":id")
  @RequireStepUp()
  @RequirePermission("users:admin")
  async setRole(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await setUserRole(this.as(principal), id, body, principal?.id));
  }

  @Delete(":id")
  @RequireStepUp()
  @RequirePermission("users:admin")
  async remove(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteUser(this.as(principal), id, principal?.id));
  }

  @Post(":id/token")
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("users:admin")
  async rotateToken(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await rotateUserToken(this.as(principal), id));
  }

  // Reset another user's MFA. Fresh admin MFA is enforced by @RequireStepUp;
  // the service refuses self-reset and revokes the target's sessions + challenges.
  @Delete(":id/mfa")
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("users:admin")
  async resetMfa(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await adminResetMfa(this.as(principal), principal, id, body));
  }
}
