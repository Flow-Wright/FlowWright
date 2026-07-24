/**
 * SMTP / email-delivery admin routes. All require
 * `settings:admin`; every mutation and the test send also require an MFA step-up.
 * The service never returns the password — reads expose only a `hasPassword`
 * flag, and mutations audit a sanitized `host:port`. A save hot-applies to the
 * running delivery worker (no restart). CSRF + rate limiting come from the global
 * guard pipeline. The "send test email" action reuses the existing
 * `POST /api/admin/notifications/email/test` route (AdminNotificationsController).
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Put } from "@nestjs/common";
import {
  deleteSmtpConfig,
  getSmtpConfig,
  updateSmtpConfig,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/admin/notifications/email")
export class AdminEmailController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  @RequirePermission("settings:admin")
  async get(): Promise<unknown> {
    return unwrap(await getSmtpConfig(this.ctx));
  }

  @Put()
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("settings:admin")
  async update(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await updateSmtpConfig(this.as(principal), body));
  }

  @Delete()
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("settings:admin")
  async remove(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteSmtpConfig(this.as(principal)));
  }
}
