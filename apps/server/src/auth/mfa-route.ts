/**
 * MFA route markers, read by the {@link PermissionGuard}.
 *
 * - `@RequireStepUp()` — the route is a sensitive mutation: an enrolled caller must
 * have verified a factor within the step-up window, else `403 auth.mfaStepUpRequired`.
 * - `@AllowWhileEnrolling()` — the route stays reachable for a session that is
 * otherwise restricted to enrollment (the MFA setup endpoints themselves).
 */
import { SetMetadata, type CustomDecorator } from "@nestjs/common";

export const REQUIRE_STEP_UP = "ff:step-up";
export const ALLOW_WHILE_ENROLLING = "ff:allow-enrolling";

/** Freshness window for step-up assurance: 10 minutes. */
export const STEP_UP_WINDOW_MS = 10 * 60 * 1000;

export function RequireStepUp(): CustomDecorator<string> {
  return SetMetadata(REQUIRE_STEP_UP, true);
}

export function AllowWhileEnrolling(): CustomDecorator<string> {
  return SetMetadata(ALLOW_WHILE_ENROLLING, true);
}
