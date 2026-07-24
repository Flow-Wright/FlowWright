/**
 * Bounded raw-body reader shared by Nest controllers and ingest functions.
 * Buffers the request body up to `max` bytes, rejecting with
 * {@link BodyTooLargeError} (→ HTTP 413) once exceeded — the raw bytes the
 * upload (IR) and webhook (HMAC) paths need, before any framework parses them.
 */
import type { IncomingMessage } from "node:http";

export const MAX_BODY_BYTES = 16 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
  }
}

export function readBody(req: IncomingMessage, max: number = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on("data", (c: Buffer) => {
      if (aborted) return; // stop buffering once over the limit; the response is sent below
      size += c.length;
      if (size > max) {
        aborted = true;
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (e) => {
      if (!aborted) reject(e);
    });
  });
}
