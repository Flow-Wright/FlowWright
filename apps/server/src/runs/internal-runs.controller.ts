/**
 * Internal worker-facing endpoint: mint a short-lived checkout credential.
 *
 * This is what keeps provider App keys / OAuth secrets off standalone workers.
 * The worker no longer holds those secrets, so instead of minting the git
 * checkout token itself it asks the control plane for one, per run.
 *
 * Like the webhook controllers it is **`@Public`** — user auth does not apply.
 * Its trust gate is the worker's own enrollment identity: the worker presents
 * `Authorization: Bearer <token>` + `X-Worker-Name`, verified against the
 * `worker_identities` table (fail-closed). The endpoint is the authorization
 * boundary: a valid identity mints only for its run's own project, and only for
 * provider-triggered runs.
 */
import { Controller, ForbiddenException, Inject, Headers, NotFoundException, Param, Post } from "@nestjs/common";
import { hashToken, resolveCheckoutCredential, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { Public } from "../auth/public.js";

@Controller("api/internal/runs")
export class InternalRunsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  @Post(":id/checkout-credential")
  @Public()
  async checkoutCredential(
    @Param("id") id: string,
    @Headers("authorization") authorization?: string,
    @Headers("x-worker-name") workerName?: string,
  ): Promise<{ token: string; username?: string; expiresAt?: number }> {
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (token === undefined || token === "" || workerName === undefined || workerName === "") {
      throw new ForbiddenException("worker identity required");
    }
    const now = (this.ctx.now ?? Date.now)();
    const identity = await this.ctx.store.verifyWorkerIdentity(workerName, hashToken(token), now);
    if (identity === null) throw new ForbiddenException("invalid worker identity");

    const run = await this.ctx.store.getRun(id);
    if (run === null || run.source === null || run.projectId === null || run.workspaceId === null) {
      throw new NotFoundException("no provider-triggered run");
    }
    const res = await resolveCheckoutCredential(
      this.ctx,
      { kind: "system", actor: `worker:${identity.name}` },
      run.workspaceId,
      run.projectId,
      run.gitSha ?? undefined,
    );
    if (!res.ok) throw new NotFoundException(res.error.message);
    const { token: mintedToken, username, expiresAt } = res.value;
    return { token: mintedToken, ...(username !== undefined ? { username } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) };
  }
}
