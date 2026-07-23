import { Buffer } from "node:buffer";

/** Opaque pagination cursor: base64url-wrapped payload string. */
export function encodeCursor(payload: string): string {
  return Buffer.from(payload, "utf8").toString("base64url");
}

/** Returns null for absent/malformed cursors (callers treat as first page). */
export function decodeCursor(cursor: string | null | undefined): string | null {
  if (cursor === undefined || cursor === null || cursor === "") return null;
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  // base64url decoding is lenient, so garbage yields junk instead of throwing;
  // reject anything that doesn't re-encode to the exact input.
  if (Buffer.from(decoded, "utf8").toString("base64url") !== cursor) return null;
  return decoded;
}
