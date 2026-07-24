/**
 * GitHub webhook ingestion. Like the legacy webhook route it is
 * **`@Public`** — its authentication is the raw-body `X-Hub-Signature-256` HMAC,
 * verified inside `ingestProviderWebhook` against the configured GitHub App's own
 * webhook secret (owned by the adapter, reached via `SERVICE_CTX.providerRegistry`).
 * The handler hijacks the reply so it can return 202 promptly after durable
 * acceptance and process the delivery on the event loop.
 */
import { Controller, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ingestProviderWebhook, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { rawBodyOf } from "../common/raw-body.js";
import { reqLog } from "../common/request-log.js";
import { Public } from "../auth/public.js";

@Controller("api/providers/github")
export class GitHubWebhookController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  /** Legacy route (multiple app configurations): resolves the default app whose config id
   * equals the provider name — the URL already baked into older single-app GitHub Apps. */
  @Post("webhook")
  @Public()
  receive(@Req() req: FastifyRequest, @Res() reply: FastifyReply): void {
    this.ingest(req, reply, "github");
  }

  /** Per-config route: a second GitHub app's webhook is disambiguated by its config id. */
  @Post(":configId/webhook")
  @Public()
  receiveForConfig(@Param("configId") configId: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply): void {
    this.ingest(req, reply, configId);
  }

  private ingest(req: FastifyRequest, reply: FastifyReply, configId: string): void {
    reply.hijack();
    void ingestProviderWebhook(req.raw, rawBodyOf(req), reply.raw, { ctx: this.ctx, logger: reqLog(req.raw) }, configId);
  }
}
