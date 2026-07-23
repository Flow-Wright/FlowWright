/**
 * Shared request-context shape for the authenticated caller. The {@link AuthGuard}
 * stashes the resolved `Principal` (or null) on the raw request; controllers and
 * the {@link PermissionGuard} read it from there. `@CurrentPrincipal()` exposes
 * it as a typed handler parameter for mutating routes that record an actor.
 */
import { createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { Principal } from "@flowwright/control-plane";

/** Property under which the AuthGuard stashes the resolved principal. */
export const PRINCIPAL_KEY = "ffPrincipal";

export type RequestWithPrincipal = FastifyRequest & { [PRINCIPAL_KEY]?: Principal | null };

export const CurrentPrincipal = createParamDecorator((_data: unknown, ctx: ExecutionContext): Principal | null => {
  const req = ctx.switchToHttp().getRequest<RequestWithPrincipal>();
  return req[PRINCIPAL_KEY] ?? null;
});

/**
 * The audit-actor string for a principal, matching the legacy `callerName`: a
 * real user contributes its name; the implicit admin of an open server (and any
 * unauthenticated caller) is recorded as "anonymous".
 */
export function actorOf(principal: Principal | null): string {
  return principal && principal.id !== "open" ? principal.name : "anonymous";
}
