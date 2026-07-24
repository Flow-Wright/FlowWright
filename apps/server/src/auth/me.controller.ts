/**
 * `GET /api/me` on the Nest host. Delegates to the framework-independent
 * {@link resolveMe} service through the injected {@link AuthProvider}, so the
 * identity contract and open-server admin fallback live outside the HTTP layer.
 */
import { Controller, Get, Inject, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { resolveMe, type AuthProvider, type ServiceContext } from "@flowwright/control-plane";
import { AUTH_PROVIDER, SERVICE_CTX } from "../common/tokens.js";
import { Public } from "./public.js";

@Controller()
export class MeController {
  constructor(
    @Inject(AUTH_PROVIDER) private readonly auth: AuthProvider,
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
  ) {}

  @Get("api/me")
  @Public()
  async me(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply): Promise<unknown> {
    // Pass the store so an untouched first-run instance can report `setupRequired`
    // (200) rather than a bare 401, driving the SPA to the onboarding wizard.
    const { status, body } = await resolveMe(req.raw, this.auth, this.ctx.store);
    void reply.status(status);
    return body;
  }
}
