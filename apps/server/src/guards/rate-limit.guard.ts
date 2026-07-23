/**
 * Per-client rate limiting  as the first global guard — the byte-equivalent
 * of the pre-Nest `onRequest` limiter. When no limiter is configured the
 * guard is a pass-through. Health probes are always exempt. On every other
 * request it stamps `x-ratelimit-limit`/`x-ratelimit-remaining`, and a rejected
 * request gets `retry-after` + a 429 `{ error: "rate limit exceeded" }`.
 */
import { type CanActivate, type ExecutionContext, HttpException, Inject, Injectable } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { RateLimiter } from "@flowwright/control-plane";
import { RATE_LIMITER } from "../common/tokens.js";

// Provider webhook endpoints are exempt so a legitimate retry burst (GitHub
// re-delivers aggressively) is never IP-rate-limited. Their
// per-request auth is the raw-body HMAC signature, not the caller's IP.
const EXEMPT = new Set(["/api/health", "/healthz", "/api/providers/github/webhook", "/api/providers/gitlab/webhook"]);

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(@Inject(RATE_LIMITER) private readonly limiter: RateLimiter) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.limiter.enabled) return true; // disabled → pass-through
    const http = context.switchToHttp();
    const req = http.getRequest<FastifyRequest>();
    const path = (req.raw.url ?? "").split("?")[0] ?? "";
    if (EXEMPT.has(path)) return true;

    const reply = http.getResponse<FastifyReply>();
    const verdict = this.limiter.check(req.ip);
    void reply.header("x-ratelimit-limit", String(this.limiter.limit));
    void reply.header("x-ratelimit-remaining", String(verdict.remaining));
    if (!verdict.allowed) {
      void reply.header("retry-after", String(Math.ceil(verdict.retryAfterMs / 1000)));
      throw new HttpException({ error: "rate limit exceeded" }, 429);
    }
    return true;
  }
}
