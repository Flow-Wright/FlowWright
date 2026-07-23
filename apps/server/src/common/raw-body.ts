/**
 * The unparsed request body, as a string.
 *
 * The Nest host is created with `{ rawBody: true }`, so Fastify captures the
 * exact bytes on `request.rawBody` *in addition to* parsing JSON for `@Body()`.
 * The upload (IR) and webhook (HMAC) paths need those exact bytes — the legacy
 * host got them by removing Fastify's body parsers, which the Nest host can't do
 * without breaking the mutation controllers' `@Body()`.
 */
import type { FastifyRequest } from "fastify";

type WithRawBody = FastifyRequest & { rawBody?: Buffer | string };

export function rawBodyOf(req: FastifyRequest): string {
  const raw = (req as WithRawBody).rawBody;
  if (raw === undefined) return "";
  return typeof raw === "string" ? raw : raw.toString("utf8");
}
