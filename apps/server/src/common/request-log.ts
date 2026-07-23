/**
 * Per-request observability for the Nest host: a request id stamped on every
 * response, and a structured completion log. A
 * Fastify `onRequest` hook owns this (not a Nest interceptor) because it must
 * fire for hijacked download/SSE/static responses too, and must run before any
 * route. The reqId-bound child logger is stashed on the raw request so the
 * execution-coupled handlers (upload/run/webhook) can log run events under the
 * same id — giving request↔run correlation.
 */
import type { IncomingMessage } from "node:http";
import type { FastifyInstance } from "fastify";
import { silentLogger, type Logger } from "@flowwright/control-plane";

const REQ_LOG = Symbol("fw.reqLog");

/** The reqId-bound logger for this request (set by {@link attachRequestObservability}). */
export function reqLog(req: IncomingMessage): Logger {
  return (req as { [REQ_LOG]?: Logger })[REQ_LOG] ?? silentLogger;
}

/** Honor an inbound `x-request-id`/correlation id, else use Fastify's request id. */
function correlationId(headers: IncomingMessage["headers"], fallback: string): string {
  const h = headers["x-request-id"] ?? headers["x-correlation-id"];
  const v = Array.isArray(h) ? h[0] : h;
  return typeof v === "string" && v.length > 0 ? v : fallback;
}

export function attachRequestObservability(fastify: FastifyInstance, baseLogger: Logger): void {
  fastify.addHook("onRequest", (request, reply, done) => {
    const reqId = correlationId(request.raw.headers, request.id);
    const log = baseLogger.child({ reqId });
    (request.raw as { [REQ_LOG]?: Logger })[REQ_LOG] = log;
    reply.raw.setHeader("x-request-id", reqId);
    const start = Date.now();
    reply.raw.on("finish", () => {
      // Log the pathname only — query strings can carry sensitive values.
      log.info("request", { method: request.method, path: request.url.split("?")[0], status: reply.raw.statusCode, ms: Date.now() - start });
    });
    done();
  });
}
