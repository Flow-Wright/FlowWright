/**
 * Admin management of server-owned worker identities. Every route requires
 * `worker:identity` (admin-only); the service enforces the product rules (one-time
 * enrollment tokens, fail-closed revocation, audit). The caller's principal
 * attributes the audit via `actorOf`.
 *
 * The identity *name* is the stable key (it's the enrollment name a worker presents),
 * so routes are keyed by `:name` rather than a generated id.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post } from "@nestjs/common";
import { createWorkerIdentity, deleteWorkerIdentity, listWorkerIdentities, rotateWorkerIdentityToken, updateWorkerIdentity, type Principal, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/admin/worker-identities")
export class AdminWorkerIdentitiesController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  @RequirePermission("worker:identity")
  async list(): Promise<unknown> {
    return await listWorkerIdentities(this.ctx);
  }

  @Post()
  @RequireStepUp()
  @RequirePermission("worker:identity")
  async create(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createWorkerIdentity(this.as(principal), body));
  }

  @Patch(":name")
  @RequireStepUp()
  @RequirePermission("worker:identity")
  async update(@Param("name") name: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await updateWorkerIdentity(this.as(principal), name, body));
  }

  @Delete(":name")
  @RequireStepUp()
  @RequirePermission("worker:identity")
  async remove(@Param("name") name: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteWorkerIdentity(this.as(principal), name));
  }

  @Post(":name/token")
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("worker:identity")
  async rotateToken(@Param("name") name: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await rotateWorkerIdentityToken(this.as(principal), name));
  }
}
