/**
 * Catch-all that delegates every otherwise-unmatched request to `handleDashboard`.
 * This reuses the framework-independent read/static layer:
 *   - the static web app (apps/web/dist) with SPA fallback;
 *   - live run events as SSE (and the JSON poll variant);
 *   - whole-run log download and per-stage log paging.
 * Anything `handleDashboard` declines becomes `{ error: "not found" }`.
 *
 * Registered as a wildcard route, so Fastify's specificity rules let every real
 * controller route win; only genuine misses reach here. The global guards still
 * run: `PermissionGuard` 401s any unauthenticated `/api/` request even without a
 * `@RequirePermission`, and the two log routes below are authorized explicitly.
 * Nothing here is an open read surface.
 */
import { All, Controller, Inject, Req, Res, UnauthorizedException } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createReadStream } from "node:fs";
import { extname, resolve } from "node:path";
import { stat } from "node:fs/promises";
import type { RunStore } from "@flowwright/runtime";
import { authorizeRunAction, handleDashboard, json, logStoreOf, userActor, type Principal, type ServiceContext } from "@flowwright/control-plane";
import { SERVICE_CTX, STORE, WEB_ROOT } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { CurrentPrincipal } from "../auth/principal.js";

const STATIC_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

@Controller()
export class FallbackController {
  constructor(
    @Inject(STORE) private readonly store: RunStore,
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
    @Inject(WEB_ROOT) private readonly webRoot: string | undefined,
  ) {}

  @All("*")
  async fallback(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<void> {
    const path = new URL(req.url, "http://localhost").pathname;
    if (this.webRoot !== undefined && !path.startsWith("/api/") && typeof reply.sendFile === "function") {
      let relative: string;
      try {
        relative = decodeURIComponent(path.replace(/^\/+/, ""));
      } catch {
        void reply.code(400).send({ error: "invalid path" });
        return;
      }
      if (relative.split("/").includes("..")) {
        void reply.code(404).send({ error: "not found" });
        return;
      }
      // Extensionless paths are client-side routes; real asset paths must not
      // fall back to HTML when they are missing.
      const file = relative === "" || extname(relative) === "" ? "index.html" : relative;
      const root = resolve(this.webRoot);
      const target = resolve(root, file);
      const info = target.startsWith(`${root}/`) ? await stat(target).catch(() => null) : null;
      if (info === null || !info.isFile()) {
        void reply.code(404).send({ error: "not found" });
        return;
      }
      const immutable = file.startsWith("assets/");
      const etag = `W/\"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}\"`;
      reply.header("etag", etag);
      reply.header("last-modified", info.mtime.toUTCString());
      reply.header("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
      reply.header("content-length", String(info.size));
      reply.type(STATIC_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
      if (req.headers["if-none-match"] === etag) {
        void reply.code(304).send();
        return;
      }
      void reply.send(createReadStream(target));
      return;
    }
    const runMatch = /^\/api\/runs\/([^/]+)\/(?:logs\/download|stages\/[^/]+\/log)$/.exec(path);
    if (runMatch) {
      if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
      unwrap(await authorizeRunAction(this.ctx, userActor(principal), decodeURIComponent(runMatch[1]!), "read"));
    }
    reply.hijack();
    if (!(await handleDashboard(req.raw, reply.raw, this.store, this.ctx.logsRoot, this.webRoot, logStoreOf(this.ctx)))) {
      json(reply.raw, 404, { error: "not found" });
    }
  }
}
