/**
 * Instance-wide announcement banners. The `active` read is available to any
 * authenticated user (it feeds the banner every signed-in user sees); all
 * management routes require `settings:admin`. No step-up — announcements are not
 * secret material. CSRF + rate limiting come from the global guard pipeline.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post } from "@nestjs/common";
import {
  createAnnouncement,
  deleteAnnouncement,
  listActiveAnnouncements,
  listAnnouncements,
  updateAnnouncement,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/announcements")
export class AnnouncementsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get("active")
  @RequirePermission("settings:read")
  async active(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    // settings:read guarantees an authenticated principal; default to viewer (least
    // access) if somehow absent.
    return unwrap(await listActiveAnnouncements(this.ctx, principal?.role ?? "viewer"));
  }

  @Get()
  @RequirePermission("settings:admin")
  async list(): Promise<unknown> {
    return unwrap(await listAnnouncements(this.ctx));
  }

  @Post()
  @HttpCode(200)
  @RequirePermission("settings:admin")
  async create(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createAnnouncement(this.as(principal), body));
  }

  @Patch(":id")
  @RequirePermission("settings:admin")
  async update(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await updateAnnouncement(this.as(principal), id, body));
  }

  @Delete(":id")
  @HttpCode(200)
  @RequirePermission("settings:admin")
  async remove(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteAnnouncement(this.as(principal), id));
  }
}
