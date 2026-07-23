/** Cache-key hashing for object keys (pack/unpack live in @flowwright/runtime). */
import { createHash } from "node:crypto";

/** Filesystem-safe object key suffix for an arbitrary cache key. */
export function cacheKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 32);
}
