/**
 * User notification inbox + preferences + subscriptions. All
 * `me` routes are self-scoped: the service constrains every query to the
 * authenticated principal, so no extra permission beyond a valid login is
 * needed (the global auth guard rejects anonymous callers).
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from "@nestjs/common";
import {
  confirmEmailVerification,
  createMyNotificationSubscription,
  deleteMyNotificationSubscription,
  getMyNotificationPreferences,
  getWorkspaceNotificationDefaults,
  listMyNotifications,
  listMyNotificationSubscriptions,
  markMyNotificationsRead,
  requestEmailVerification,
  sendTestEmail,
  listDeliveriesAdmin,
  retryDeliveryAdmin,
  updateMyDigestSettings,
  listWorkspaceNotificationChannels,
  createWorkspaceNotificationChannel,
  updateWorkspaceNotificationChannel,
  deleteWorkspaceNotificationChannel,
  testWorkspaceNotificationChannel,
  myUnreadNotificationCount,
  putMyNotificationPreferences,
  putWorkspaceNotificationDefaults,
  updateMyNotification,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { CurrentPrincipal } from "../auth/principal.js";
import { RequirePermission } from "../auth/require-permission.js";

@Controller("api/me")
export class NotificationsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  @Get("notifications")
  async list(
    @CurrentPrincipal() principal: Principal | null,
    @Query("limit") limit: string | undefined,
    @Query("cursor") cursor: string | undefined,
    @Query("unread") unread: string | undefined,
    @Query("category") category: string | undefined,
    @Query("workspaceId") workspaceId: string | undefined,
  ): Promise<unknown> {
    return unwrap(
      await listMyNotifications(this.ctx, principal, {
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(unread === "true" ? { unreadOnly: true } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(workspaceId !== undefined ? { workspaceId } : {}),
      }),
    );
  }

  @Get("notifications/unread-count")
  async unreadCount(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await myUnreadNotificationCount(this.ctx, principal));
  }

  @Patch("notifications/:id")
  async patch(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string, @Body() body: unknown): Promise<unknown> {
    return unwrap(await updateMyNotification(this.ctx, principal, id, body));
  }

  @Post("notifications/mark-read")
  @HttpCode(200)
  async markRead(@CurrentPrincipal() principal: Principal | null, @Body() body: unknown): Promise<unknown> {
    return unwrap(await markMyNotificationsRead(this.ctx, principal, body));
  }

  @Get("notification-preferences")
  async getPreferences(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await getMyNotificationPreferences(this.ctx, principal));
  }

  @Put("notification-preferences")
  async putPreferences(@CurrentPrincipal() principal: Principal | null, @Body() body: unknown): Promise<unknown> {
    return unwrap(await putMyNotificationPreferences(this.ctx, principal, body));
  }

  @Get("notification-subscriptions")
  async listSubscriptions(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await listMyNotificationSubscriptions(this.ctx, principal));
  }

  @Post("notification-subscriptions")
  @HttpCode(201)
  async createSubscription(@CurrentPrincipal() principal: Principal | null, @Body() body: unknown): Promise<unknown> {
    return unwrap(await createMyNotificationSubscription(this.ctx, principal, body));
  }

  @Delete("notification-subscriptions/:id")
  async deleteSubscription(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string): Promise<unknown> {
    return unwrap(await deleteMyNotificationSubscription(this.ctx, principal, id));
  }

  @Post("notification-email/verify")
  @HttpCode(200)
  async requestVerify(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await requestEmailVerification(this.ctx, principal));
  }

  @Post("notification-email/verify/confirm")
  @HttpCode(200)
  async confirmVerify(@CurrentPrincipal() principal: Principal | null, @Body() body: unknown): Promise<unknown> {
    return unwrap(await confirmEmailVerification(this.ctx, principal, body));
  }

  @Put("notification-digest-settings")
  async digestSettings(@CurrentPrincipal() principal: Principal | null, @Body() body: unknown): Promise<unknown> {
    return unwrap(await updateMyDigestSettings(this.ctx, principal, body));
  }
}

/** Admin: exercise the configured email channel with an explicit recipient. */
@Controller("api/admin/notifications")
export class AdminNotificationsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  @Post("email/test")
  @HttpCode(200)
  @RequirePermission("settings:admin")
  async test(@Body() body: unknown): Promise<unknown> {
    const to = typeof body === "object" && body !== null ? (body as { to?: unknown }).to : undefined;
    return unwrap(await sendTestEmail(this.ctx, to));
  }

  @Get("deliveries")
  @RequirePermission("settings:admin")
  async deliveries(@Query("state") state: string | undefined, @Query("limit") limit: string | undefined): Promise<unknown> {
    return unwrap(await listDeliveriesAdmin(this.ctx, { ...(state !== undefined ? { state } : {}), ...(limit !== undefined ? { limit: Number(limit) } : {}) }));
  }

  @Post("deliveries/:id/retry")
  @HttpCode(200)
  @RequirePermission("settings:admin")
  async retry(@Param("id") id: string): Promise<unknown> {
    return unwrap(await retryDeliveryAdmin(this.ctx, id));
  }
}

/** Workspace webhook channels: admin-managed destinations; the URL is write-only. */
@Controller("api/workspaces/:id/notification-channels")
export class WorkspaceNotificationChannelsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  @Get()
  @RequirePermission("workspace:read")
  async list(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string): Promise<unknown> {
    return unwrap(await listWorkspaceNotificationChannels(this.ctx, principal!, id));
  }

  @Post()
  @HttpCode(201)
  @RequirePermission("workspace:read")
  async create(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string, @Body() body: unknown): Promise<unknown> {
    return unwrap(await createWorkspaceNotificationChannel(this.ctx, principal!, id, body));
  }

  @Patch(":channelId")
  @RequirePermission("workspace:read")
  async update(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string, @Param("channelId") channelId: string, @Body() body: unknown): Promise<unknown> {
    return unwrap(await updateWorkspaceNotificationChannel(this.ctx, principal!, id, channelId, body));
  }

  @Delete(":channelId")
  @RequirePermission("workspace:read")
  async remove(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string, @Param("channelId") channelId: string): Promise<unknown> {
    return unwrap(await deleteWorkspaceNotificationChannel(this.ctx, principal!, id, channelId));
  }

  @Post(":channelId/test")
  @HttpCode(200)
  @RequirePermission("workspace:read")
  async test(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string, @Param("channelId") channelId: string): Promise<unknown> {
    return unwrap(await testWorkspaceNotificationChannel(this.ctx, principal!, id, channelId));
  }
}

/** Workspace-admin defaults live under the workspace tree, gated like other workspace settings. */
@Controller("api/workspaces/:id/notification-defaults")
export class WorkspaceNotificationDefaultsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  @Get()
  @RequirePermission("workspace:read")
  async get(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string): Promise<unknown> {
    return unwrap(await getWorkspaceNotificationDefaults(this.ctx, principal!, id));
  }

  @Put()
  @RequirePermission("workspace:read")
  async put(@CurrentPrincipal() principal: Principal | null, @Param("id") id: string, @Body() body: unknown): Promise<unknown> {
    return unwrap(await putWorkspaceNotificationDefaults(this.ctx, principal!, id, body));
  }
}
