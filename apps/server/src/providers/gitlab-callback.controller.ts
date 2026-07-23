/**
 * GitLab OAuth callback. GitLab redirects the admin's browser here
 * after they authorize the OAuth application. `@Public` — its authentication is
 * the short-lived, signed `state` (issued only after a workspace admin passed
 * `manageIntegrations`); the owning workspace is resolved from that state, and the
 * OAuth `code` is exchanged for per-installation tokens server-side.
 */
import { Controller, Get, Inject, Param, Query, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { completeAccountLink, completeInstallCallback, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { Public } from "../auth/public.js";

@Controller("api/providers/gitlab")
export class GitLabCallbackController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  /** Legacy default-app callback (multiple app configurations: config id == provider name). */
  @Get("callback")
  @Public()
  callback(@Query("code") code: string | undefined, @Query("state") state: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    return this.complete(code, state, reply);
  }

  /** Per-config callback: a second GitLab app is disambiguated by its config id. */
  @Get(":configId/callback")
  @Public()
  callbackForConfig(@Param("configId") configId: string, @Query("code") code: string | undefined, @Query("state") state: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    return this.complete(code, state, reply, configId);
  }

  private async complete(code: string | undefined, state: string | undefined, reply: FastifyReply, configId?: string): Promise<void> {
    const result = await completeInstallCallback(this.ctx, { provider: "gitlab", ...(configId !== undefined ? { configId } : {}), code: code ?? "", state: state ?? "" });
    const to = result.ok ? `/w/${encodeURIComponent(result.value.slug)}/integrations?connected=1` : `/?scm_error=gitlab`;
    void reply.redirect(to, 302);
  }

  /** User account-link callback (legacy default app). */
  @Get("account-callback")
  @Public()
  accountCallback(@Query("code") code: string | undefined, @Query("state") state: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    return this.completeLink(code, state, reply);
  }

  /** User account-link callback (per-config app). */
  @Get(":configId/account-callback")
  @Public()
  accountCallbackForConfig(@Param("configId") configId: string, @Query("code") code: string | undefined, @Query("state") state: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    return this.completeLink(code, state, reply, configId);
  }

  private async completeLink(code: string | undefined, state: string | undefined, reply: FastifyReply, configId?: string): Promise<void> {
    const result = await completeAccountLink(this.ctx, { provider: "gitlab", ...(configId !== undefined ? { configId } : {}), code: code ?? "", state: state ?? "" });
    void reply.redirect(result.ok ? "/profile?linked=1" : `/profile?scm_error=gitlab`, 302);
  }
}
