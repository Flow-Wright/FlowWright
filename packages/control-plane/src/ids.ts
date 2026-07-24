import { randomBytes } from "node:crypto";

/** Non-secret entity id: `<prefix>-<hex>`. */
export function newId(prefix: string, bytes: number): string {
  return `${prefix}-${randomBytes(bytes).toString("hex")}`;
}

/** Secret bearer token: `<prefix><random>`; caller stores only its hash. */
export function newSecretToken(prefix: string, bytes: number, encoding: "hex" | "base64url"): string {
  return `${prefix}${randomBytes(bytes).toString(encoding)}`;
}
