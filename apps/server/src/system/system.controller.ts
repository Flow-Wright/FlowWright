/**
 * Read-only operational routes on the Nest host: metrics, storage usage, and
 * queue stats. Queue-backed metrics degrade to zeros when no queue is configured;
 * worker metrics and storage figures are store-backed.
 */
import { Controller, Get, Inject, Query, Res, UnauthorizedException, UseGuards } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { collectMetrics, listWorkers, metricsSummary, queueStats, renderPrometheus, searchRuns, storageUsage, type Principal, type RetentionPolicy, type ServiceContext } from "@flowwright/control-plane";
import { RETENTION, SERVICE_CTX } from "../common/tokens.js";
import { Public } from "../auth/public.js";
import { RequirePermission } from "../auth/require-permission.js";
import { MetricsScrapeGuard } from "../auth/metrics-scrape.guard.js";
import { CurrentPrincipal } from "../auth/principal.js";

@Controller("api")
export class SystemController {
  constructor(
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
    @Inject(RETENTION) private readonly retention: RetentionPolicy | undefined,
  ) {}

  // Metrics carry a dedicated scrape token so Prometheus can read them without a
  // user account; `storage`/`queue` stay plain authenticated reads. `@Public()`
  // lets the scrape guard (not the default read gate) be the gatekeeper.
  @Get("metrics")
  @Public()
  @UseGuards(MetricsScrapeGuard)
  async metrics(@Query("format") format: string | undefined, @Res() reply: FastifyReply): Promise<void> {
    const qs = await queueStats(this.ctx);
    const metrics = collectMetrics(await listWorkers(this.ctx), qs, qs.byCapacityState, {
      ...(this.ctx.metrics !== undefined ? { runtime: this.ctx.metrics.snapshot() } : {}),
      ...(this.ctx.emailAdapter !== undefined
        ? {
            notificationDeliveries: await this.ctx.store.countNotificationDeliveriesByState(),
            digestBacklog: await this.ctx.store.countPendingDigestGroups((this.ctx.now ?? Date.now)()),
            ...(this.ctx.emailCircuitOpen !== undefined ? { emailCircuitOpen: this.ctx.emailCircuitOpen() } : {}),
          }
        : {}),
      ...(await (async () => {
        const lag = await this.ctx.store.countUnprocessedNotificationEvents();
        const nowMs = (this.ctx.now ?? Date.now)();
        return { notificationEventsUnprocessed: lag.count, notificationEventsOldestAgeMs: lag.oldestOccurredAt === null ? null : nowMs - lag.oldestOccurredAt };
      })()),
      nowMs: (this.ctx.now ?? Date.now)(),
    });
    const accept = String(reply.request.headers.accept ?? "");
    if (accept.includes("text/plain") || format === "prometheus") {
      void reply.status(200).header("content-type", "text/plain; version=0.0.4; charset=utf-8").send(renderPrometheus(metrics));
    } else {
      void reply.status(200).send(metrics);
    }
  }

  @Get("storage")
  async storage(): Promise<unknown> {
    const usage = await storageUsage(this.ctx);
    return this.retention?.maxArtifactBytes !== undefined ? { ...usage, quota: this.retention.maxArtifactBytes } : usage;
  }

  @Get("queue")
  async queue(): Promise<unknown> {
    return await queueStats(this.ctx);
  }

  // Dashboard aggregates: a free-text run search and time-window run metrics.
  // Both are run-visibility reads, gated by `run:read` (viewer and up).
  @Get("search")
  @RequirePermission("run:read")
  search(@Query("q") q: string | undefined, @Query("limit") limit: string | undefined, @CurrentPrincipal() principal: Principal | null): unknown {
    const cap = limit !== undefined && Number.isFinite(Number(limit)) ? Number(limit) : undefined;
    return searchRuns(this.ctx, requirePrincipal(principal), q ?? "", cap);
  }

  @Get("metrics/summary")
  @RequirePermission("run:read")
  metricsSummary(@CurrentPrincipal() principal: Principal | null): unknown {
    return metricsSummary(this.ctx, requirePrincipal(principal));
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
