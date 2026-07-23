/**
 * `@Public()` — opt a route out of the authenticated-by-default read gate.
 *
 * The {@link PermissionGuard} treats any `/api` route with no `@RequirePermission`
 * as "must be authenticated" on a configured server; a private server should not
 * expose reads to anonymous network clients. A few
 * endpoints must stay reachable without a principal — liveness (`/api/health`),
 * auth-state discovery (`/api/me`), the login/logout flow, and HMAC-verified
 * webhooks. Mark those `@Public()`. The static web app / SPA shell (any non-`/api`
 * path) is always allowed by the guard without needing this.
 */
import { SetMetadata } from "@nestjs/common";

export const PUBLIC_ROUTE = "ff:public-route";

export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(PUBLIC_ROUTE, true);
