/**
 * Outbound-proxy admin routes. All require `settings:admin`; every
 * mutation and the connection test also require an MFA step-up. The service
 * never returns the password — reads expose only a `hasPassword` flag, and
 * mutations audit a sanitized origin. CSRF + rate limiting come from the global
 * guard pipeline.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Post, Put } from "@nestjs/common";
import {
  deleteOutboundProxyConfig,
  getOutboundProxyConfig,
  testOutboundProxyConnection,
  updateOutboundProxyConfig,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/admin/network/outbound-proxy")
export class AdminNetworkController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  @RequirePermission("settings:admin")
  async get(): Promise<unknown> {
    return unwrap(await getOutboundProxyConfig(this.ctx));
  }

  @Put()
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("settings:admin")
  async update(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await updateOutboundProxyConfig(this.as(principal), body));
  }

  @Delete()
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("settings:admin")
  async remove(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteOutboundProxyConfig(this.as(principal)));
  }

  @Post("test")
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("settings:admin")
  async test(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await testOutboundProxyConnection(this.as(principal), body));
  }
}
