/**
 * Service-account management (password-less, token-only automation identities).
 * Creation lives here; listing, role changes, token rotation, and deletion reuse
 * the `/api/admin/users` routes (a service account *is* a user, carrying
 * `kind: "service"`). Admin-only, like the rest of user management.
 */
import { Body, Controller, HttpCode, Inject, Post } from "@nestjs/common";
import { createServiceAccount, type Principal, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/admin/service-accounts")
export class AdminServiceAccountsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  @Post()
  @HttpCode(201)
  @RequireStepUp()
  @RequirePermission("users:admin")
  async create(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createServiceAccount({ ...this.ctx, actor: actorOf(principal) }, body));
  }
}
