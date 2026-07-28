/**
 * Read-only dashboard handler over a run store: the SPA at `/` plus
 * `GET /api/runs` and `GET /api/runs/:id` (run + stages + logs). Used by the Nest server host.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { FileLogStore, type LogStore, type RunStore } from "@flowwright/runtime";
import type { RunSummaryDto } from "@flowwright/api-contract";
import { DEFAULT_LOG_LIMIT, MAX_LOG_LIMIT, readStageLogChunk, streamRunLogs } from "./logs.js";
import { buildRunDetail, buildRunEventsPage, isTerminal } from "./reads.js";
import type { MetricsRegistry } from "./metrics-registry.js";
import type { EventNotifier } from "./event-notifier.js";

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Handle a dashboard GET route. Returns true if it handled the request.
 * `webRoot` (the built `apps/web/dist`) is served when present; without a build
 * there is no web app to serve and the caller renders a 404.
 */
export async function handleDashboard(req: IncomingMessage, res: ServerResponse, store: RunStore, logsRoot: string, webRoot?: string, logStore?: LogStore): Promise<boolean> {
  // `logStore` is the configured backend; the filesystem default only applies
  // when a caller has none. Constructing FileLogStore unconditionally here made
  // log download and stage paging read a local path that is empty on a remote store.
  const logs = logStore ?? new FileLogStore(logsRoot);
  if (req.method !== "GET") return false;
  const path = new URL(req.url ?? "/", "http://localhost").pathname;

  if (path === "/api/runs") {
    const runs: RunSummaryDto[] = await store.listRuns(100);
    json(res, 200, runs);
    return true;
  }
  const ev = /^\/api\/runs\/([^/]+)\/events$/.exec(path);
  if (ev) {
    await serveRunEvents(req, res, store, decodeURIComponent(ev[1]!));
    return true;
  }
  // Whole-run log download (streamed attachment) — before the generic detail route.
  const dl = /^\/api\/runs\/([^/]+)\/logs\/download$/.exec(path);
  if (dl) {
    const id = decodeURIComponent(dl[1]!);
    const run = await store.getRun(id);
    if (run === null) {
      json(res, 404, { error: "run not found" });
      return true;
    }
    // streamRunLogs writes its 200 before the first stage read, so a later
    // failure can only be ended, not answered — a second writeHead would throw.
    void streamRunLogs(res, logs, id, await store.getStages(id)).catch(() => res.end());
    return true;
  }

  // Paged slice of one stage's log by byte offset (`?after=&limit=`).
  const lg = /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/log$/.exec(path);
  if (lg) {
    const id = decodeURIComponent(lg[1]!);
    const stageId = decodeURIComponent(lg[2]!);
    if ((await store.getRun(id)) === null) {
      json(res, 404, { error: "run not found" });
      return true;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const after = toCursor(url.searchParams.get("after"));
    const limit = toLimit(url.searchParams.get("limit"));
    json(res, 200, await readStageLogChunk(logs, id, stageId, after, limit));
    return true;
  }

  const m = /^\/api\/runs\/([^/]+)$/.exec(path);
  if (m) {
    const id = decodeURIComponent(m[1]!);
    const detail = await buildRunDetail(store, logsRoot, id);
    if (detail === null) {
      json(res, 404, { error: "run not found" });
      return true;
    }
    json(res, 200, detail);
    return true;
  }

  // Static web app (built apps/web/dist) for any non-API GET. Without a build
  // there is nothing to serve: the caller turns `false` into a 404.
  if (!path.startsWith("/api/") && webRoot !== undefined && (await serveWeb(webRoot, path, res))) return true;
  return false;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

/** Serve a file from the built web app, with SPA fallback to index.html. */
async function serveWeb(webRoot: string, urlPath: string, res: ServerResponse): Promise<boolean> {
  const root = resolve(webRoot);
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath.replace(/^\/+/, ""));
  let filePath = resolve(root, rel);
  if (filePath !== root && !filePath.startsWith(root + "/")) return false; // path traversal

  let info = await stat(filePath).catch(() => null);
  if (info === null || !info.isFile()) {
    if (extname(rel) !== "") return false; // a missing asset, not a client route
    filePath = join(root, "index.html"); // SPA route → app shell
    info = await stat(filePath).catch(() => null);
    if (info === null || !info.isFile()) return false;
  }
  try {
    const ext = extname(filePath);
    const immutable = rel.startsWith("assets/");
    const etag = `W/\"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}\"`;
    if (res.req.headers["if-none-match"] === etag) {
      res.writeHead(304, { etag, "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache" });
      res.end();
      return true;
    }
    res.writeHead(200, {
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      "content-length": String(info.size),
      "last-modified": info.mtime.toUTCString(),
      etag,
    });
    createReadStream(filePath).pipe(res);
    return true;
  } catch {
    return false;
  }
}

/**
 * Serve a run's live events: SSE when the client sends `Accept: text/event-stream`,
 * else a single JSON poll page. The cursor comes from the standard `Last-Event-ID`
 * reconnect header, falling back to `?after=`. Handles its own 404.
 *
 * Shared by the dashboard read handler and the auth-gated Nest `/api/runs/:id/events`
 * route. Browser sessions authenticate this stream with the `HttpOnly` session
 * cookie (carried automatically by `EventSource` same-origin) and CLI/automation
 * with a bearer token.
 */
export async function serveRunEvents(req: IncomingMessage, res: ServerResponse, store: RunStore, runId: string, metrics?: MetricsRegistry, notifier?: EventNotifier): Promise<void> {
  if ((await store.getRun(runId)) === null) {
    json(res, 404, { error: "run not found" });
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  const lastEventId = headerNumber(req.headers["last-event-id"]);
  const after = lastEventId ?? toCursor(url.searchParams.get("after"));
  if ((req.headers.accept ?? "").includes("text/event-stream")) {
    // With a notifier, appends wake the stream instantly  and the poll
    // drops to a slow safety net; without one we keep the legacy 200ms poll.
    streamRunEvents(req, res, store, runId, after, notifier ? SAFETY_POLL_MS : 200, metrics, notifier);
    return;
  }
  // `done` lets a poller/streamer stop once the run reached a terminal state.
  json(res, 200, (await buildRunEventsPage(store, runId, after))!); // run existence checked above
}

/** Slow safety-net poll when a notifier drives the wake-ups. A missed
 * notification (or an append from another process, pre-) costs at most
 * this much latency — never a gap, since every drain is cursor-based. */
const SAFETY_POLL_MS = 2000;

/**
 * Live event stream for a run: drain the durable log from `after`, then keep
 * tailing it until the run is terminal. Because it reads the shared event store
 * (not an in-memory fan-out), it works for runs executed by *any* process and
 * survives reconnects — the browser's `EventSource` resends `Last-Event-ID`,
 * which maps back to the cursor. Each frame carries `id: <sequence>` so a dropped
 * connection resumes with zero gaps and zero duplicates.
 *
 * when a {@link EventNotifier} is supplied, an append in this process
 * wakes the stream immediately and the poll is just a safety net — so live
 * viewers no longer each hammer the database every 200ms. The durable log stays
 * authoritative; the notifier only changes *when* we drain, never *what*.
 */
function streamRunEvents(req: IncomingMessage, res: ServerResponse, store: RunStore, runId: string, after: number, pollMs = 200, metrics?: MetricsRegistry, notifier?: EventNotifier): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no", // disable proxy buffering (nginx)
  });
  metrics?.sseOpen();

  let cursor = after;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleTicks = 0;
  let inFlight = false;
  let woken = false; // a notify arrived while a drain was already running
  // Keep proxies/clients alive during quiet stretches (~every 4s, independent of pollMs).
  const keepAliveEvery = Math.max(1, Math.round(4000 / pollMs));
  let unsubscribe: () => void = () => {};

  const stop = (): void => {
    if (closed) return; // one decrement per connection, however it ends
    closed = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
    metrics?.sseClose();
  };
  req.on("close", stop);
  // A drain awaits the store between writes, so the client can disconnect mid-drain and a late
  // write would emit ERR_STREAM_WRITE_AFTER_END. Handle the error (never crash the process) and
  // never write to a socket that's already gone.
  res.on("error", stop);
  const canWrite = (): boolean => !closed && !res.writableEnded && !res.destroyed;
  const write = (chunk: string): void => { if (canWrite()) res.write(chunk); };
  const end = (): void => { if (canWrite()) res.end(); };

  /** One cursor drain. Returns true when the stream has ended (terminal/gone/closed). */
  const drain = async (): Promise<boolean> => {
    if (!canWrite()) return true; // client gone — stop the stream
    let batch: Awaited<ReturnType<RunStore["getRunEvents"]>>;
    try {
      batch = await store.getRunEvents(runId, cursor, 500);
    } catch {
      return true; // store closed (shutdown) — let the connection drop
    }
    for (const e of batch) {
      write(`id: ${e.sequence}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      cursor = e.sequence;
    }
    const run = await store.getRun(runId);
    if (run === null) {
      write(`event: error\ndata: ${JSON.stringify({ error: "run not found" })}\n\n`);
      end();
      return true;
    }
    if (isTerminal(run.status) && cursor >= (await store.lastEventSequence(runId))) {
      write(`event: done\ndata: ${JSON.stringify({ status: run.status, cursor })}\n\n`);
      end();
      return true;
    }
    idleTicks = batch.length > 0 ? 0 : idleTicks + 1;
    if (idleTicks > 0 && idleTicks % keepAliveEvery === 0) write(`: keep-alive\n\n`);
    return false;
  };

  // Coalescing pump: a notify during an in-flight drain re-runs once after it,
  // so concurrent drains can't interleave (and duplicate) events.
  const pump = async (): Promise<void> => {
    if (closed || inFlight) {
      if (!closed) woken = true;
      return;
    }
    inFlight = true;
    let ended = false;
    try {
      ended = await drain();
    } finally {
      inFlight = false;
    }
    if (closed || ended) return;
    if (woken) {
      woken = false;
      void pump();
      return;
    }
    timer = setTimeout(() => void pump(), pollMs);
  };

  unsubscribe = notifier
    ? notifier.subscribe(runId, () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        void pump();
      })
    : () => {};
  void pump();
}

function toCursor(value: string | null): number {
  const n = Number(value ?? "0");
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function toLimit(value: string | null): number {
  const n = Number(value ?? "");
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LOG_LIMIT;
  return Math.min(n, MAX_LOG_LIMIT);
}

function headerNumber(value: string | string[] | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(Array.isArray(value) ? value[0] : value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** A standalone read-only dashboard request handler. */
export function createDashboardHandler(store: RunStore, logsRoot: string, webRoot?: string): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      if (!(await handleDashboard(req, res, store, logsRoot, webRoot))) json(res, 404, { error: "not found" });
    })();
  };
}
