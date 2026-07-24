/**
 * Outbound-proxy admin service. Reads/writes the single
 * fleet-default proxy row, encrypting the password with the instance secret key
 * and never returning it. The read DTO exposes only a `hasPassword` flag; audit
 * details carry a sanitized origin (`host[:port]`) — never the URL with creds,
 * the username, or the password.
 *
 * This service stops at storage + safe administration. The isolated connection
 * *test* is a validated shell here; the real transport dial and client wiring
 * live in the shared outbound-network package.
 */
import type {
  OutboundProxyConfigDto,
  OutboundProxyTestResultDto,
  UpdateOutboundProxyConfig,
} from "@flowwright/api-contract";
import { parseProxyUrl, parseUpdateOutboundProxyConfigRequest } from "@flowwright/api-contract";
import type { OutboundProxyRow } from "@flowwright/runtime";
import { createOutboundContext, type ResolvedProxy } from "@flowwright/outbound-network";
import { decryptSecret, encryptSecret } from "./secrets.js";
import { recordAudit, type ServiceContext, type ServiceResult } from "./services/index.js";
import { ok, invalid, forbidden } from "./services/index.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

/** Sanitized `host[:port]` for audit/diagnostics, or null when there's no url. */
function sanitizedOrigin(url: string | null): string | null {
  if (url === null) return null;
  const p = parseProxyUrl(url);
  return p.ok ? p.value.host : null;
}

function toDto(ctx: ServiceContext, row: OutboundProxyRow | null): OutboundProxyConfigDto {
  if (row === null) {
    return {
      enabled: false,
      url: null,
      username: null,
      hasPassword: false,
      noProxy: [],
      source: "default",
      configuredRevision: null,
      activeRevision: ctx.outboundProxyActiveRevision ?? null,
      restartRequired: false,
    };
  }
  const active = ctx.outboundProxyActiveRevision ?? row.revision;
  return {
    enabled: row.enabled,
    url: row.url,
    username: row.username,
    hasPassword: row.passwordEnc !== null,
    noProxy: row.noProxy,
    source: row.source,
    configuredRevision: row.revision,
    activeRevision: active,
    restartRequired: active !== row.revision,
  };
}

export async function getOutboundProxyConfig(ctx: ServiceContext): Promise<ServiceResult<OutboundProxyConfigDto>> {
  return ok(toDto(ctx, await ctx.store.getOutboundProxy()));
}

/** Whether the safe (non-secret) fields differ — used to decide a revision bump. */
function safeFieldsEqual(a: OutboundProxyRow, b: OutboundProxyRow): boolean {
  return (
    a.enabled === b.enabled &&
    a.url === b.url &&
    a.username === b.username &&
    a.source === b.source &&
    JSON.stringify(a.noProxy) === JSON.stringify(b.noProxy)
  );
}

export async function updateOutboundProxyConfig(
  ctx: ServiceContext,
  body: unknown,
): Promise<ServiceResult<OutboundProxyConfigDto>> {
  const parsed = parseUpdateOutboundProxyConfigRequest(body);
  if (!parsed.ok) return invalid(parsed.error.error);
  const patch: UpdateOutboundProxyConfig = parsed.value;

  const current = await ctx.store.getOutboundProxy();
  if (current !== null && current.source === "file")
    return forbidden("outbound proxy is managed by the config file and cannot be edited here");

  const enabled = patch.enabled ?? current?.enabled ?? false;
  const url = patch.url ?? current?.url ?? null;
  const username = patch.username !== undefined ? patch.username : (current?.username ?? null);
  const noProxy = patch.noProxy ?? current?.noProxy ?? [];

  let passwordEnc: string | null;
  let passwordChanged = false;
  if (patch.clearPassword === true) {
    passwordEnc = null;
    passwordChanged = current?.passwordEnc !== null;
  } else if (patch.password !== undefined) {
    if (ctx.secretKey === undefined) return invalid("secret key is not configured; cannot store a proxy password");
    passwordEnc = encryptSecret(ctx.secretKey, patch.password);
    passwordChanged = true;
  } else {
    passwordEnc = current?.passwordEnc ?? null;
  }

  // Coherence: username and a stored password are both-or-neither (Basic auth).
  const hasUser = username !== null && username !== "";
  const hasPass = passwordEnc !== null;
  if (hasUser !== hasPass) return invalid("username and password must be set together");
  if (enabled && url === null) return invalid("an enabled proxy requires a url");

  const next: OutboundProxyRow = {
    enabled,
    url,
    username: username === "" ? null : username,
    passwordEnc,
    noProxy,
    source: "ui",
    revision: current?.revision ?? 0,
    updatedAt: now(ctx),
    updatedBy: ctx.actor ?? "anonymous",
  };

  const changed = current === null || !safeFieldsEqual(current, next) || passwordChanged;
  if (changed) next.revision = (current?.revision ?? 0) + 1;
  else next.updatedAt = current.updatedAt; // no-op save: don't churn the timestamp/revision

  const saved = await ctx.store.putOutboundProxy(next);
  if (changed) {
    await recordAudit(ctx, "outbound_proxy.update", "outbound_proxy", {
      enabled: saved.enabled,
      origin: sanitizedOrigin(saved.url),
      bypassCount: saved.noProxy.length,
      source: saved.source,
      revision: saved.revision,
    });
  }
  return ok(toDto(ctx, saved));
}

export async function deleteOutboundProxyConfig(ctx: ServiceContext): Promise<ServiceResult<OutboundProxyConfigDto>> {
  const current = await ctx.store.getOutboundProxy();
  if (current !== null && current.source === "file")
    return forbidden("outbound proxy is managed by the config file and cannot be deleted here");

  const next: OutboundProxyRow = {
    enabled: false,
    url: null,
    username: null,
    passwordEnc: null,
    noProxy: [],
    source: "ui",
    revision: (current?.revision ?? 0) + 1,
    updatedAt: now(ctx),
    updatedBy: ctx.actor ?? "anonymous",
  };
  const saved = await ctx.store.putOutboundProxy(next);
  await recordAudit(ctx, "outbound_proxy.delete", "outbound_proxy", { revision: saved.revision });
  return ok(toDto(ctx, saved));
}

/** A neutral default probe target when the admin doesn't supply one. */
const DEFAULT_TEST_DESTINATION = "https://example.com";

/**
 * Isolated connection test: build a throwaway transport from the draft
 * config and probe a destination through it, without touching the configured or
 * active revision. A stored password is reusable only when the draft targets the
 * saved config (same url). The response is sanitized — no bodies, auth headers,
 * or credential-bearing URLs.
 */
export async function testOutboundProxyConnection(
  ctx: ServiceContext,
  body: unknown,
): Promise<ServiceResult<OutboundProxyTestResultDto>> {
  const parsed = parseUpdateOutboundProxyConfigRequest(body);
  if (!parsed.ok) return invalid(parsed.error.error);
  const draft = parsed.value;
  if (draft.url === undefined) return invalid("a url is required to test the proxy");

  // Destination to probe: an admin-supplied `destination`, else a neutral default.
  let destination = DEFAULT_TEST_DESTINATION;
  if (typeof body === "object" && body !== null && "destination" in body) {
    const d = (body as { destination?: unknown }).destination;
    if (typeof d !== "string") return invalid("destination must be a URL string");
    const parsedDest = parseDestination(d);
    if (!parsedDest.ok) return parsedDest;
    destination = parsedDest.value;
  }

  // Resolve the effective password: draft-supplied, or the stored one only when
  // the draft targets the saved config (same url).
  const current = await ctx.store.getOutboundProxy();
  let password: string | null = null;
  if (draft.password !== undefined) {
    password = draft.password;
  } else if (current !== null && current.passwordEnc !== null && draft.url === current.url) {
    if (ctx.secretKey === undefined) return invalid("secret key is not configured");
    try {
      password = decryptSecret(ctx.secretKey, current.passwordEnc);
    } catch {
      return invalid("stored proxy password could not be decrypted");
    }
  }

  const resolved: ResolvedProxy = {
    url: draft.url,
    username: draft.username ?? null,
    password,
    noProxy: draft.noProxy ?? [],
  };

  await recordAudit(ctx, "outbound_proxy.test", "outbound_proxy", { origin: sanitizedOrigin(draft.url) });

  const transport = createOutboundContext(resolved);
  const start = (ctx.now ?? Date.now)();
  try {
    const result = await transport.testConnect(destination);
    return ok({
      success: result.ok,
      elapsedMs: (ctx.now ?? Date.now)() - start,
      destinationHost: new URL(destination).host,
      routed: result.routed,
      category: result.category,
    });
  } finally {
    await transport.shutdown();
  }
}

/** Validate an admin-supplied test destination (absolute http(s) URL). */
function parseDestination(raw: string): ServiceResult<string> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return invalid("destination must be an absolute http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return invalid("destination must be http or https");
  return ok(u.href);
}
