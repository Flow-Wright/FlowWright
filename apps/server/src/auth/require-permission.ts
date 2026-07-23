/**
 * `@RequirePermission(p)` marks a route (or controller) as needing permission
 * `p`. The {@link PermissionGuard} reads this metadata and authorizes the
 * request's `Principal` against it — the declarative analog of the legacy
 * inline `gate(req, res, opts, "project:update")` call, so authorization for a
 * route lives in one visible place on the handler.
 */
import { SetMetadata, type CustomDecorator } from "@nestjs/common";
import type { Permission } from "@flowwright/control-plane";

export const REQUIRE_PERMISSION = "ff:permission";

export function RequirePermission(permission: Permission): CustomDecorator<string> {
  return SetMetadata(REQUIRE_PERMISSION, permission);
}
