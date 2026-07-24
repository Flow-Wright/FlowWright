/**
 * Authorization: enforce a route's `@RequirePermission(...)`, and gate reads
 * behind authentication by default.
 *
 * - A route with `@RequirePermission(p)` needs a principal holding `p` (null → 401,
 * insufficient → 403) — the exact `{ error, need, role }` bodies the legacy `gate`
 * produced, so clients see identical behavior across hosts.
 * - A route with neither `@RequirePermission` nor `@Public` is an *authenticated*
 * read: configured servers must not stream/return run, project, worker, audit
 * or system data to anonymous network clients. On an *open* server the
 * `AuthGuard` resolves the implicit admin, so reads stay open.
 * - `@Public` routes (liveness, `/api/me`, login/logout, webhooks) and the static
 * web app / SPA shell (any non-`/api` path, which must load before login) always
 * pass without a principal.
 */
import { type CanActivate, type ExecutionContext, ForbiddenException, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { authorize, type Permission } from "@flowwright/control-plane";
import { REQUIRE_PERMISSION } from "./require-permission.js";
import { PUBLIC_ROUTE } from "./public.js";
import { ALLOW_WHILE_ENROLLING, REQUIRE_STEP_UP, STEP_UP_WINDOW_MS } from "./mfa-route.js";
import { PRINCIPAL_KEY, type RequestWithPrincipal } from "./principal.js";

@Injectable()
export class PermissionGuard implements CanActivate {
  // Inject by explicit token: vitest transpiles via esbuild, which does not emit
  // decorator metadata, so type-based DI (`reflector: Reflector`) would fail under test.
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const handlers = [context.getHandler(), context.getClass()];
    const required = this.reflector.getAllAndOverride<Permission | undefined>(REQUIRE_PERMISSION, handlers);
    const req = context.switchToHttp().getRequest<RequestWithPrincipal>();
    const principal = req[PRINCIPAL_KEY] ?? null;

    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(PUBLIC_ROUTE, handlers) === true;

    if (required === undefined) {
      // No explicit permission: public routes and the static web app stay open;
      // every other API read needs an authenticated caller.
      if (isPublic) return true;
      if (!(req.raw?.url ?? req.url ?? "").startsWith("/api/")) return true; // static web app / SPA shell
      if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
      this.enforceMfa(principal, handlers);
      return true;
    }

    if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
    if (principal.forcePasswordChange === true) {
      throw new ForbiddenException({ error: "password change required" });
    }
    this.enforceMfa(principal, handlers);
    if (!authorize(principal, required)) {
      throw new ForbiddenException({ error: "forbidden", need: required, role: principal.role });
    }
    return true;
  }

  /**
   * MFA gates, independent of authorization:
   * - a session restricted to enrollment may only reach `@AllowWhileEnrolling` routes;
   * - a `@RequireStepUp` mutation needs an enrolled caller's fresh MFA verification.
   */
  private enforceMfa(principal: { mfaEnrollmentRequired?: boolean; mfaEnabled?: boolean; mfaVerifiedAt?: number | null }, handlers: Parameters<Reflector["getAllAndOverride"]>[1]): void {
    if (principal.mfaEnrollmentRequired === true && this.reflector.getAllAndOverride<boolean | undefined>(ALLOW_WHILE_ENROLLING, handlers) !== true) {
      throw new ForbiddenException({ error: "mfa enrollment required", code: "auth.mfaEnrollmentRequired" });
    }
    if (this.reflector.getAllAndOverride<boolean | undefined>(REQUIRE_STEP_UP, handlers) === true && principal.mfaEnabled === true) {
      const fresh = principal.mfaVerifiedAt != null && Date.now() - principal.mfaVerifiedAt <= STEP_UP_WINDOW_MS;
      if (!fresh) throw new ForbiddenException({ error: "step-up required", code: "auth.mfaStepUpRequired" });
    }
  }
}
