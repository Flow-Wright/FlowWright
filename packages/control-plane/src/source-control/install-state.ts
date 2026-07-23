/**
 * Signed OAuth/App-install state.
 *
 * The browser install flow leaves FlowWright (redirect to the provider) and comes
 * back on a public callback the provider calls. To bind that round-trip to the
 * requesting workspace + admin, we hand the provider a short-lived, HMAC-signed
 * `state` and verify it on return — the callback never trusts a raw workspace id
 * from the query string.
 *
 * The token is `base64url(payloadJson).base64url(hmacSha256(payload))`, keyed by
 * the server secret.  is stateless (HMAC + expiry + workspace/actor binding);
 * a true single-use nonce store is a later hardening item — the random
 * `nonce` here already makes each token unique.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface InstallStatePayload {
  /** Target workspace the installation binds to. */
  workspaceId: string;
  /** The admin who initiated the connect (re-checked on callback). */
  actorId: string;
  /** Provider key, e.g. `github`. */
  provider: string;
  /** App config being installed (multiple app configurations); defaults to `provider` on
   * read for tokens minted before multiple app configurations. */
  configId?: string;
  /** Absolute expiry (ms since epoch). */
  exp: number;
  /** Random uniqueness (defeats token replay collisions). */
  nonce: string;
  /** Auto-onboarding: scan the connected org and auto-create branch-projects. */
  autoScan?: boolean;
  /** Pipeline file the scan looks for (default `pipeline.ts`). */
  pipelinePath?: string;
  /** Optional branch include-glob for the scan. */
  branchFilter?: string;
}

const b64url = (b: Buffer): string => b.toString("base64url");

function sign(secret: Buffer, payload: string): string {
  return b64url(createHmac("sha256", secret).update(payload).digest());
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Produce a signed state token binding the connect flow to a workspace + actor. */
export function signInstallState(secret: Buffer, payload: InstallStatePayload): string {
  const json = JSON.stringify(payload);
  const body = b64url(Buffer.from(json, "utf8"));
  return `${body}.${sign(secret, body)}`;
}

/** Verify a state token: signature, structure, and expiry. Returns the payload or
 * null (never throws for a bad token). `now` is injectable for tests. */
export function verifyInstallState(secret: Buffer, token: string, now: number = Date.now()): InstallStatePayload | null {
  if (typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  if (!safeEqual(mac, sign(secret, body))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.workspaceId !== "string" || typeof p.actorId !== "string" || typeof p.provider !== "string" || typeof p.exp !== "number" || typeof p.nonce !== "string") {
    return null;
  }
  if (p.exp <= now) return null;
  return {
    workspaceId: p.workspaceId,
    actorId: p.actorId,
    provider: p.provider,
    configId: typeof p.configId === "string" ? p.configId : p.provider,
    exp: p.exp,
    nonce: p.nonce,
    ...(p.autoScan === true ? { autoScan: true } : {}),
    ...(typeof p.pipelinePath === "string" ? { pipelinePath: p.pipelinePath } : {}),
    ...(typeof p.branchFilter === "string" ? { branchFilter: p.branchFilter } : {}),
  };
}

/** Signed state binding a user-OAuth account-link round-trip to the requesting user
 * (who was authenticated when the link began; the public callback trusts this signed id
 * rather than a raw query param). Reuses the same HMAC + expiry as the install state. */
export interface AccountLinkStatePayload {
  /** The local user who initiated the link (re-checked on callback). */
  userId: string;
  /** Provider key, e.g. `github`. */
  provider: string;
  /** App config the identity is proven against. */
  configId: string;
  /** Absolute expiry (ms since epoch). */
  exp: number;
  /** Random uniqueness. */
  nonce: string;
}

export function signAccountLinkState(secret: Buffer, payload: AccountLinkStatePayload): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  return `${body}.${sign(secret, body)}`;
}

export function verifyAccountLinkState(secret: Buffer, token: string, now: number = Date.now()): AccountLinkStatePayload | null {
  if (typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  if (!safeEqual(token.slice(dot + 1), sign(secret, body))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.userId !== "string" || typeof p.provider !== "string" || typeof p.configId !== "string" || typeof p.exp !== "number" || typeof p.nonce !== "string") return null;
  if (p.exp <= now) return null;
  return { userId: p.userId, provider: p.provider, configId: p.configId, exp: p.exp, nonce: p.nonce };
}
