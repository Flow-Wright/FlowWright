/**
 * GitHub App installation callback. GitHub redirects the admin's
 * browser here after they install the App. Like the webhook route it is
 * **`@Public`** — its authentication is the short-lived, HMAC-signed `state`
 * verified server-side (which was only issued after a workspace admin passed
 * `manageIntegrations`). The owning workspace is resolved from that signed state,
 * never from an unsigned query parameter.
 */
import { Controller, Get, Inject, Param, Query, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { completeAccountLink, completeInstallCallback, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { Public } from "../auth/public.js";

@Controller("api/providers/github")
export class GitHubCallbackController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  /** Legacy default-app callback (multiple app configurations: config id == provider name). */
  @Get("callback")
  @Public()
  callback(
    @Query("installation_id") installationId: string | undefined,
    @Query("state") state: string | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    return this.complete("github", installationId, state, reply);
  }

  /** Per-config callback: a second GitHub app is disambiguated by its config id. */
  @Get(":configId/callback")
  @Public()
  callbackForConfig(
    @Param("configId") configId: string,
    @Query("installation_id") installationId: string | undefined,
    @Query("state") state: string | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    return this.complete("github", installationId, state, reply, configId);
  }

  private async complete(
    provider: string,
    installationId: string | undefined,
    state: string | undefined,
    reply: FastifyReply,
    configId?: string,
  ): Promise<void> {
    const result = await completeInstallCallback(this.ctx, {
      provider,
      ...(configId !== undefined ? { configId } : {}),
      installationId: installationId ?? "",
      state: state ?? "",
    });
    // Always land the browser back in the SPA (same origin). Encode success/failure
    // in the query so the Integrations page can show a toast — never leak the reason.
    const to = result.ok
      ? `/w/${encodeURIComponent(result.value.slug)}/integrations?connected=1`
      : `/?scm_error=${provider}`;
    void reply.redirect(to, 302);
  }

  /** User account-link callback (legacy default app). */
  @Get("account-callback")
  @Public()
  accountCallback(@Query("code") code: string | undefined, @Query("state") state: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    return this.completeLink("github", code, state, reply);
  }

  /** User account-link callback (per-config app). */
  @Get(":configId/account-callback")
  @Public()
  accountCallbackForConfig(@Param("configId") configId: string, @Query("code") code: string | undefined, @Query("state") state: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    return this.completeLink("github", code, state, reply, configId);
  }

  private async completeLink(provider: string, code: string | undefined, state: string | undefined, reply: FastifyReply, configId?: string): Promise<void> {
    const result = await completeAccountLink(this.ctx, { provider, ...(configId !== undefined ? { configId } : {}), code: code ?? "", state: state ?? "" });
    void reply.redirect(result.ok ? "/profile?linked=1" : `/profile?scm_error=${provider}`, 302);
  }
}
