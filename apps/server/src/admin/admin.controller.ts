/**
 * Admin actions on the Nest host: manual retention GC (`POST /api/admin/gc`,
 * which runs the configured retention policy injected via `RETENTION`) and a
 * streaming DB-snapshot backup (`GET /api/admin/backup`). Both are `settings:admin`.
 */
import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Res,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import type { RunStore } from "@flowwright/runtime";
import {
  artifactStoreOf,
  effectiveRetentionPolicy,
  logStoreOf,
  recordAudit,
  runGc,
  serveBackup,
  type Principal,
  type RetentionPolicy,
  type ServiceContext,
} from "@flowwright/control-plane";
import {
  CONFIG_RELOAD,
  RETENTION,
  SERVICE_CTX,
  STORE,
} from "../common/tokens.js";
import { RequirePermission } from "../auth/require-permission.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";
import type { ReloadResult } from "../config-runtime.js";

@Controller("api/admin")
export class AdminController {
  constructor(
    @Inject(STORE) private readonly store: RunStore,
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
    @Inject(RETENTION) private readonly retention: RetentionPolicy | undefined,
    @Inject(CONFIG_RELOAD)
    private readonly reload: (() => Promise<ReloadResult>) | undefined
  ) {}

  @Post("gc")
  @HttpCode(200)
  @RequirePermission("settings:admin")
  async gc(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    // Honour runtime retention overrides (settings) on top of the env policy.
    const policy: RetentionPolicy = await effectiveRetentionPolicy(
      this.store,
      this.retention ?? {}
    );
    // Through the CONFIGURED stores, exactly as the scheduled sweep does: the
    // defaults are filesystem-backed, so on an object store this pruned the rows
    // and left the bytes, while reporting them freed.
    const report = await runGc(
      this.store,
      this.ctx.logsRoot,
      policy,
      Date.now(),
      artifactStoreOf(this.ctx),
      logStoreOf(this.ctx)
    );
    await recordAudit(
      { ...this.ctx, actor: actorOf(principal) },
      "gc.run",
      "storage",
      { prunedRuns: report.prunedRuns, freedBytes: report.freedBytes }
    );
    return report;
  }

  /** Re-read and apply the config file (config-as-code). Operational + resources
   * are applied live; infra/security changes are reported as restart-required.
   * Equivalent to sending the server SIGHUP, for operators without shell access. */
  @Post("reload")
  @HttpCode(200)
  @RequirePermission("settings:admin")
  async reloadConfig(
    @CurrentPrincipal() principal: Principal | null
  ): Promise<ReloadResult> {
    if (this.reload === undefined)
      throw new ServiceUnavailableException("no config file is configured");
    const result = await this.reload();
    await recordAudit(
      { ...this.ctx, actor: actorOf(principal) },
      "config.reload",
      "server",
      { ok: result.ok, restartRequired: result.restartRequired }
    );
    if (!result.ok)
      throw new BadRequestException(result.error ?? "config reload failed");
    return result;
  }

  /** Stream a consistent DB snapshot as a download (backup). */
  @Get("backup")
  @RequirePermission("settings:admin")
  async backup(
    @CurrentPrincipal() principal: Principal | null,
    @Res() reply: FastifyReply
  ): Promise<void> {
    reply.hijack();
    // serveBackup answers its own failures (501 for a store with no in-process
    // snapshot). This is the last resort: without the headersSent guard it ends
    // the response with no status at all, which reads as a truncated download.
    void serveBackup(reply.raw, this.store)
      // Audited on the way out, with the outcome: a store with no in-process
      // snapshot (Postgres) answers 501, and recording up front logged a backup
      // that never happened.
      .then((ok) =>
        recordAudit(
          { ...this.ctx, actor: actorOf(principal) },
          "backup.create",
          "database",
          { ok }
        )
      )
      .catch(() => {
        if (!reply.raw.headersSent)
          reply.raw.writeHead(500, { "content-type": "application/json" });
        reply.raw.end();
      });
  }
}
