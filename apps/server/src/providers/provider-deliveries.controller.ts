import { Controller, Get, HttpCode, Inject, Param, Post, Query, UnauthorizedException } from "@nestjs/common";
import { listWorkspaceDeliveries, replayDelivery, retryDelivery, userActor, type Principal, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";
import { RequirePermission } from "../auth/require-permission.js";

/** Provider webhook delivery diagnostics. */
@Controller("api/workspaces/:workspaceId/provider-deliveries")
@RequirePermission("workspace:read")
export class ProviderDeliveriesController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  private as(principal: Principal): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  async list(@Param("workspaceId") workspaceId: string, @Query("limit") limit: string | undefined, @Query("before") before: string | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(
      await listWorkspaceDeliveries(this.ctx, userActor(p), workspaceId, {
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
        ...(before !== undefined ? { before: Number(before) } : {}),
      }),
    );
  }

  @Post(":deliveryId/retry")
  @HttpCode(200)
  async retry(@Param("workspaceId") workspaceId: string, @Param("deliveryId") deliveryId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await retryDelivery(this.as(p), userActor(p), workspaceId, deliveryId));
  }

  @Post(":deliveryId/replay")
  @HttpCode(200)
  async replay(@Param("workspaceId") workspaceId: string, @Param("deliveryId") deliveryId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    return unwrap(await replayDelivery(this.as(p), userActor(p), workspaceId, deliveryId));
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
