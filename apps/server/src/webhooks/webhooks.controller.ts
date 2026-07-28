/**
 * Inbound provider webhooks. Unlike every other mutating route this one has
 * **no** `@RequirePermission`: the request's raw-body HMAC
 * signature *is* its authentication, verified inside `ingestWebhook` against the
 * configured secret. The raw bytes come from Fastify's captured `rawBody`, so the
 * signature is computed over exactly what the provider sent.
 */
import { Controller, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ingestWebhook, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX, WEBHOOK_SECRET } from "../common/tokens.js";
import { rawBodyOf } from "../common/raw-body.js";
import { reqLog } from "../common/request-log.js";
import { Public } from "../auth/public.js";

@Controller("api/webhooks")
export class WebhooksController {
  constructor(
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
    @Inject(WEBHOOK_SECRET) private readonly webhookSecret: string | undefined,
  ) {}

  @Post(":provider")
  @Public()
  receive(@Param("provider") provider: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply): void {
    reply.hijack();
    // Hijacked, so an unhandled rejection would leave the provider waiting for a
    // response that never comes — and it retries on 5xx, which is what we want.
    void ingestWebhook(req.raw, rawBodyOf(req), reply.raw, { ctx: this.ctx, logger: reqLog(req.raw) }, provider, this.webhookSecret).catch((e: unknown) => {
      reqLog(req.raw).error("webhook.ingest_error", { provider, error: e instanceof Error ? e.message : String(e) });
      if (!reply.raw.headersSent) reply.raw.writeHead(500, { "content-type": "application/json" });
      reply.raw.end();
    });
  }
}
