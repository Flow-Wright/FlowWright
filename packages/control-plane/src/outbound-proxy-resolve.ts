/**
 * Resolve the *effective* outbound proxy for a process from stored/
 * declared config into a plaintext {@link ResolvedProxy} the transport package
 * consumes. Decryption happens here (control plane owns the secret key); the
 * transport package stays policy-free.
 *
 * Fail-closed: an enabled proxy whose password can't be decrypted throws rather
 * than resolving to a direct connection.
 */
import type { SecretRef } from "@flowwright/api-contract";
import { normalizeNoProxy } from "@flowwright/api-contract";
import type { ResolvedProxy } from "@flowwright/outbound-network";
import type { OutboundProxyRow } from "@flowwright/runtime";
import { decryptSecret } from "./secrets.js";

/** Decrypt a stored proxy row into an effective config, or null when direct. */
export function resolveEffectiveProxy(row: OutboundProxyRow | null, secretKey: Buffer | undefined): ResolvedProxy | null {
  if (row === null || !row.enabled || row.url === null) return null;
  let password: string | null = null;
  if (row.passwordEnc !== null) {
    if (secretKey === undefined) throw new Error("outbound proxy password is stored but no secret key is configured");
    password = decryptSecret(secretKey, row.passwordEnc); // throws → fail-closed at boot
  }
  return { url: row.url, username: row.username, password, noProxy: row.noProxy };
}

/** A standalone worker's local outbound-proxy override block. */
export interface WorkerProxyOverride {
  mode?: "inherit" | "disabled" | "custom" | undefined;
  url?: string | undefined;
  username?: string | undefined;
  password?: SecretRef | undefined;
  noProxy?: string[] | undefined;
}

/**
 * Apply a worker's local override to the central effective proxy:
 * `disabled` → direct, `custom` → the worker's own proxy (its password resolved
 * from a SecretRef), `inherit`/absent → the central config unchanged.
 */
export function resolveWorkerProxy(
  override: WorkerProxyOverride | undefined,
  central: ResolvedProxy | null,
  resolveSecret: (ref: SecretRef) => string | undefined,
): ResolvedProxy | null {
  const mode = override?.mode ?? "inherit";
  if (mode === "disabled") return null;
  if (mode === "custom") {
    if (override?.url === undefined || override.url === "") throw new Error("worker custom proxy requires a url");
    let password: string | null = null;
    if (override.password !== undefined) {
      const p = resolveSecret(override.password);
      if (p === undefined || p === "") throw new Error("worker custom proxy password could not be resolved");
      password = p;
    }
    const normalized = normalizeNoProxy(override.noProxy ?? []);
    return {
      url: override.url,
      username: override.username !== undefined && override.username !== "" ? override.username : null,
      password,
      noProxy: normalized.ok ? normalized.value : [],
    };
  }
  return central;
}
