/**
 * `GET /api/health` and `/healthz` on the Nest host. The controller is a thin
 * HTTP boundary: it injects the store probe + server info by token and delegates
 * to the framework-independent {@link resolveHealth} service, so the health
 * contract stays stable for existing clients.
 */
import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { resolveHealth, type HealthInfo, type HealthProbe } from "@flowwright/control-plane";
import { SERVER_INFO, STORE } from "../common/tokens.js";
import { Public } from "../auth/public.js";

@Controller()
export class HealthController {
  constructor(
    @Inject(STORE) private readonly store: HealthProbe,
    @Inject(SERVER_INFO) private readonly info: HealthInfo,
  ) {}

  @Get(["api/health", "healthz"])
  @Public()
  health(@Res({ passthrough: true }) reply: FastifyReply): unknown {
    const { status, body } = resolveHealth(this.store, this.info);
    void reply.status(status);
    return body;
  }
}
