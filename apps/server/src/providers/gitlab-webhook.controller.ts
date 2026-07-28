/**
 * GitLab webhook ingestion. `@Public` like the GitHub route —
 * authentication is the `X-Gitlab-Token` shared secret, compared inside
 * `ingestProviderWebhook` against the per-installation secret resolved from the
 * webhook's project. Provider-neutral ingest; only the provider key differs.
 */
import { Controller, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ingestProviderWebhook, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { rawBodyOf } from "../common/raw-body.js";
import { reqLog } from "../common/request-log.js";
import { Public } from "../auth/public.js";

@Controller("api/providers/gitlab")
export class GitLabWebhookController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  /** Legacy default-app route (multiple app configurations: config id == provider name). */
  @Post("webhook")
  @Public()
  receive(@Req() req: FastifyRequest, @Res() reply: FastifyReply): void {
    this.ingest(req, reply, "gitlab");
  }

  /** Per-config route: a second GitLab app is disambiguated by its config id. */
  @Post(":configId/webhook")
  @Public()
  receiveForConfig(@Param("configId") configId: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply): void {
    this.ingest(req, reply, configId);
  }

  private ingest(req: FastifyRequest, reply: FastifyReply, configId: string): void {
    reply.hijack();
    // The reply is hijacked, so an unhandled rejection here would leave the
    // provider waiting for a response that never comes — and it retries on 5xx,
    // which is the outcome we want when ingestion fails before it can answer.
    void ingestProviderWebhook(req.raw, rawBodyOf(req), reply.raw, { ctx: this.ctx, logger: reqLog(req.raw) }, configId).catch((e: unknown) => {
      reqLog(req.raw).error("provider.webhook.ingest_error", { error: e instanceof Error ? e.message : String(e) });
      if (!reply.raw.headersSent) reply.raw.writeHead(500, { "content-type": "application/json" });
      reply.raw.end();
    });
  }
}
