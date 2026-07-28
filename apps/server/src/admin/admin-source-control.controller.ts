/**
 * Admin management of source-control provider *apps*: the GitHub App /
 * GitLab OAuth-app registration, DB-backed and admin-managed (not config-as-code).
 * All `settings:admin`. Saving encrypts secrets into an instance credential and
 * rebuilds the live provider registry; reads never return secret material and carry
 * the callback/webhook URLs derived from `externalBaseUrl` for the admin to configure
 * in the provider's app settings.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, UnauthorizedException } from "@nestjs/common";
import {
  beginInstallForInstance,
  createProviderConfig,
  deleteProviderConfig,
  getProviderConfigDto,
  listProviderConfigDtos,
  testProviderConfig,
  updateProviderConfig,
  userActor,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { NotFoundException } from "@nestjs/common";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/admin/source-control/providers")
@RequirePermission("settings:admin")
export class AdminSourceControlController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  async list(): Promise<unknown> {
    return listProviderConfigDtos(this.ctx);
  }

  @Get(":id")
  async detail(@Param("id") id: string): Promise<unknown> {
    const dto = await getProviderConfigDto(this.ctx, id);
    if (dto === null) throw new NotFoundException(`unknown provider config "${id}"`);
    return dto;
  }

  @Post()
  @HttpCode(200)
  @RequireStepUp()
  async create(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createProviderConfig(this.as(principal), body));
  }

  @Patch(":id")
  @RequireStepUp()
  async update(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await updateProviderConfig(this.as(principal), id, body));
  }

  @Post(":id/test")
  @HttpCode(200)
  async test(@Param("id") id: string): Promise<unknown> {
    return unwrap(await testProviderConfig(this.ctx, id));
  }

  // Begin the redirect install from the admin shell (no workspace context): the org
  // account onboards into a workspace named after it. Returns the provider install URL.
  @Post(":id/install-url")
  @HttpCode(200)
  async installUrl(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
    return unwrap(await beginInstallForInstance(this.as(principal), userActor(principal), id));
  }

  @Delete(":id")
  @RequireStepUp()
  async remove(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteProviderConfig(this.as(principal), id));
  }
}
