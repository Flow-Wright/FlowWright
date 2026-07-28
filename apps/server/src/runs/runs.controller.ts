/**
 * Run routes on the Nest host. Each handler is a thin boundary over the
 * framework-independent read services and application services.
 */
import { Controller, ForbiddenException, Get, HttpCode, Inject, NotFoundException, Param, Post, Query, Req, Res, UnauthorizedException } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { RunStore } from "@flowwright/runtime";
import {
  buildRunDetail,
  cancelRun,
  ingestRunUpload,
  listArtifacts,
  listWorkers,
  listRuns,
  retryRun,
  replayRun,
  artifactStoreOf,
  logStoreOf,
  serveArtifact,
  serveRunEvents,
  streamArtifactsTarGz,
  testResults,
  compareRuns,
  authorizeRunAction,
  userActor,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX, STORE } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { rawBodyOf } from "../common/raw-body.js";
import { reqLog } from "../common/request-log.js";
import { RequirePermission } from "../auth/require-permission.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/runs")
export class RunsController {
  constructor(
    @Inject(STORE) private readonly store: RunStore,
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
  ) {}

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  async list(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return await listRuns(this.ctx, requirePrincipal(principal), 100);
  }

  /** Accept an uploaded IR and execute it (sync JSON or live SSE). The raw body
   * is read from Fastify's captured `rawBody`; the streaming is handled on the
   * raw response by the shared ingest service. */
  @Post()
  @RequirePermission("run:trigger")
  async upload(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<void> {
    const p = requirePrincipal(principal);
    // Uploaded plans are intentionally unassigned to a workspace. Only an
    // instance administrator may create or subsequently access those runs.
    if (p.role !== "admin") throw new ForbiddenException({ error: "forbidden", need: "instance_admin", role: p.role });
    reply.hijack();
    await ingestRunUpload(req.raw, rawBodyOf(req), reply.raw, { ctx: this.as(p), logger: reqLog(req.raw) });
  }

  /**
   * Live run events — SSE (`Accept: text/event-stream`) or a JSON poll fallback.
   * Live run events are a gated read: a configured server must not stream a run's
   * progress/logs to unauthenticated network clients. The browser authenticates
   * with the session cookie (carried by same-origin `EventSource`), and
   * CLI/automation authenticate with a bearer token.
   *
   * Whole-run log download and per-stage log paging live on the FallbackController
   * via `handleDashboard`; that controller authenticates and authorizes both with
   * `authorizeRunAction`, so they are gated to the same standard as this route.
   */
  @Get(":id/events")
  @RequirePermission("run:read")
  async events(@Param("id") id: string, @Req() req: FastifyRequest, @Res() reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<void> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "read"));
    reply.hijack();
    await serveRunEvents(req.raw, reply.raw, this.store, id, this.ctx.metrics, this.ctx.notifier);
  }

  @Get(":id")
  async detail(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "read"));
    const detail = await buildRunDetail(this.store, this.ctx.logsRoot, id, { workers: await listWorkers(this.ctx) }, logStoreOf(this.ctx));
    if (detail === null) throw new NotFoundException({ error: "run not found" });
    return detail;
  }

  @Get(":id/tests")
  async tests(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "read"));
    return await testResults(this.ctx, id);
  }

  @Get(":id/artifacts")
  async artifacts(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "read"));
    return await listArtifacts(this.ctx, id);
  }

  @Get(":id/compare")
  async compare(@Param("id") id: string, @Query("against") against: string | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const actor = userActor(requirePrincipal(principal));
    const target = unwrap(await authorizeRunAction(this.ctx, actor, id, "read"));
    if (against !== undefined) unwrap(await authorizeRunAction(this.ctx, actor, against, "read", target.run.workspaceId ?? undefined));
    return unwrap(await compareRuns(this.ctx, id, against));
  }

  /** Download all (optionally `?prefix=`-filtered) artifacts of a run as a
   * gzipped tar. Streams on the raw response so Fastify can send bytes directly. */
  @Get(":id/artifacts.tgz")
  async artifactsTar(@Param("id") id: string, @Query("prefix") prefix: string | undefined, @Res() reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<void> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "read"));
    reply.hijack();
    const names = (await listArtifacts(this.ctx, id)).map((a) => a.name).filter((n) => n.startsWith(prefix ?? ""));
    if (names.length === 0) {
      reply.raw.writeHead(404, { "content-type": "application/json" });
      reply.raw.end(JSON.stringify({ error: "no artifacts" }));
      return;
    }
    void streamArtifactsTarGz(reply.raw, artifactStoreOf(this.ctx), id, names, `${id}-artifacts.tar.gz`).catch(() => reply.raw.end());
  }

  /** Download a single artifact file by name (the wildcard segment). */
  @Get(":id/artifacts/*")
  async artifactFile(@Param("id") id: string, @Req() req: { params: Record<string, string> }, @Res() reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<void> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "read"));
    reply.hijack();
    const name = decodeURIComponent(req.params["*"] ?? "");
    if (!(await serveArtifact(reply.raw, artifactStoreOf(this.ctx), id, name))) {
      reply.raw.writeHead(404, { "content-type": "application/json" });
      reply.raw.end(JSON.stringify({ error: "artifact not found" }));
    }
  }

  /** Cancel a run: terminate it if queued, else signal its worker. */
  @Post(":id/cancel")
  @HttpCode(200)
  @RequirePermission("workspace:read")
  async cancel(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "cancelRun"));
    return unwrap(await cancelRun(this.as(principal), id));
  }

  /** Retry a terminal project run (re-checkout + re-run) as a new queued run. */
  @Post(":id/retry")
  @HttpCode(202)
  @RequirePermission("workspace:read")
  async retry(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "retryRun"));
    const ctx = this.as(principal);
    const result = unwrap(await retryRun(ctx, id, `retry:${ctx.actor}`)) as { runId: string };
    return { runId: result.runId, status: "queued" };
  }

  /** Replay an uploaded run's exact stored IR as a new run. */
  @Post(":id/replay")
  @HttpCode(202)
  @RequirePermission("workspace:read")
  async replay(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    unwrap(await authorizeRunAction(this.ctx, userActor(requirePrincipal(principal)), id, "retryRun"));
    const ctx = this.as(principal);
    const result = unwrap(await replayRun(ctx, id, `replay:${ctx.actor}`)) as { runId: string };
    return { runId: result.runId, status: "queued" };
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
