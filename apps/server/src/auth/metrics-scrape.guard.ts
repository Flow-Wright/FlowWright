/**
 * Authorize `GET /api/metrics` for a Prometheus scrape.
 *
 * The route is `@Public()` so the authenticated-by-default read gate doesn't reject
 * an account-less scraper — this guard is the actual check, and it deliberately
 * does NOT mint a principal: the scrape token unlocks *only* this endpoint, never
 * the rest of the read layer. Access is granted when either
 *   - the request already carries an authenticated principal (a logged-in
 *     user/admin curling metrics), or
 *   - a metrics token is configured and the request's `Authorization: Bearer`
 *     matches it (constant-time).
 * Otherwise 401, exactly like any other gated read.
 */
import { type CanActivate, type ExecutionContext, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";
import { METRICS_TOKEN } from "../common/tokens.js";
import { PRINCIPAL_KEY, type RequestWithPrincipal } from "./principal.js";

@Injectable()
export class MetricsScrapeGuard implements CanActivate {
  constructor(@Inject(METRICS_TOKEN) private readonly metricsToken: string | undefined) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RequestWithPrincipal>();
    if ((req[PRINCIPAL_KEY] ?? null) !== null) return true; // a logged-in reader

    const header = (req.raw?.headers.authorization ?? "").trim();
    const presented = /^Bearer\s+(.+)$/i.exec(header)?.[1];
    if (this.metricsToken !== undefined && presented !== undefined && constantTimeEqual(presented, this.metricsToken)) {
      return true;
    }
    throw new UnauthorizedException({ error: "unauthorized" });
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
