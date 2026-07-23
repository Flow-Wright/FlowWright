/**
 * Authentication: resolve the caller's `Principal` and stash it on the request.
 *
 * This guard never rejects — it only *populates* context (the {@link PermissionGuard}
 * decides). That split preserves the legacy semantics exactly: public read
 * routes stay open even with a missing/invalid token, while protected routes get
 * a principal (or null) to authorize. On an open server (no identity configured)
 * the caller is the implicit admin, matching the legacy `gate`/`/api/me`.
 */
import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import type { AuthProvider, Principal } from "@flowwright/control-plane";
import { AUTH_PROVIDER } from "../common/tokens.js";
import { PRINCIPAL_KEY, type RequestWithPrincipal } from "./principal.js";

const OPEN_ADMIN: Principal = { id: "open", name: "open", role: "admin" };

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(AUTH_PROVIDER) private readonly auth: AuthProvider) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithPrincipal>();
    req[PRINCIPAL_KEY] = (await this.auth.configured()) ? await this.auth.authenticate(req.raw) : OPEN_ADMIN;
    return true;
  }
}
