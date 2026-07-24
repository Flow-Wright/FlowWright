/**
 * SMTP (email delivery) admin service. Reads/writes the single fleet-default
 * SMTP row, encrypting the password with the instance secret key and never
 * returning it — the read DTO exposes only a `hasPassword` flag. A successful
 * write is hot-applied to the running delivery worker via `ctx.smtpApply` (no
 * restart), so `activeRevision` always equals `configuredRevision`.
 *
 * The actual SMTP transport (nodemailer) lives in the server host; this service
 * stops at storage + safe administration and delegates the live rebuild to the
 * host-injected `smtpApply` — control-plane stays SMTP-free.
 */
import type { SmtpConfigDto } from "@flowwright/api-contract";
import { parseUpdateSmtpConfigRequest, type UpdateSmtpConfig } from "@flowwright/api-contract";
import type { SmtpConfigRow } from "@flowwright/runtime";
import { encryptSecret } from "./secrets.js";
import { recordAudit, type ServiceContext, type ServiceResult } from "./services/index.js";
import { ok, invalid, forbidden } from "./services/index.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

type RateLimits = { perUserPerHour: number; perWorkspacePerHour: number; perInstancePerHour: number };

function parseRateLimits(json: string | null): RateLimits | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as RateLimits;
  } catch {
    return null;
  }
}

function toDto(row: SmtpConfigRow | null): SmtpConfigDto {
  if (row === null) {
    return {
      enabled: false,
      host: null,
      port: 587,
      tls: "starttls",
      username: null,
      hasPassword: false,
      from: null,
      replyTo: null,
      externalBaseUrl: null,
      timeoutMs: 15_000,
      maxAttempts: 8,
      rateLimits: null,
      source: "default",
      configuredRevision: null,
      activeRevision: null,
    };
  }
  return {
    enabled: row.enabled,
    host: row.host,
    port: row.port,
    tls: row.tls,
    username: row.username,
    hasPassword: row.passwordEnc !== null,
    from: row.fromAddress,
    replyTo: row.replyTo,
    externalBaseUrl: row.externalBaseUrl,
    timeoutMs: row.timeoutMs,
    maxAttempts: row.maxAttempts,
    rateLimits: parseRateLimits(row.rateLimitsJson),
    source: row.source,
    // Hot-applied on save, so the running worker's revision always matches.
    configuredRevision: row.revision,
    activeRevision: row.revision,
  };
}

export async function getSmtpConfig(ctx: ServiceContext): Promise<ServiceResult<SmtpConfigDto>> {
  return ok(toDto(await ctx.store.getSmtpConfig()));
}

/** Whether the safe (non-secret) fields differ — used to decide a revision bump. */
function safeFieldsEqual(a: SmtpConfigRow, b: SmtpConfigRow): boolean {
  return (
    a.enabled === b.enabled &&
    a.host === b.host &&
    a.port === b.port &&
    a.tls === b.tls &&
    a.username === b.username &&
    a.fromAddress === b.fromAddress &&
    a.replyTo === b.replyTo &&
    a.externalBaseUrl === b.externalBaseUrl &&
    a.timeoutMs === b.timeoutMs &&
    a.maxAttempts === b.maxAttempts &&
    a.rateLimitsJson === b.rateLimitsJson &&
    a.source === b.source
  );
}

export async function updateSmtpConfig(
  ctx: ServiceContext,
  body: unknown,
): Promise<ServiceResult<SmtpConfigDto>> {
  const parsed = parseUpdateSmtpConfigRequest(body);
  if (!parsed.ok) return invalid(parsed.error.error);
  const patch: UpdateSmtpConfig = parsed.value;

  const current = await ctx.store.getSmtpConfig();
  if (current !== null && current.source === "file")
    return forbidden("email delivery is managed by the config file and cannot be edited here");

  const enabled = patch.enabled ?? current?.enabled ?? false;
  const host = patch.host !== undefined ? (patch.host === "" ? null : patch.host) : (current?.host ?? null);
  const port = patch.port ?? current?.port ?? 587;
  const tls = patch.tls ?? current?.tls ?? "starttls";
  const username = patch.username !== undefined ? patch.username : (current?.username ?? null);
  const fromAddress = patch.from !== undefined ? patch.from : (current?.fromAddress ?? null);
  const replyTo = patch.replyTo !== undefined ? patch.replyTo : (current?.replyTo ?? null);
  const externalBaseUrl =
    patch.externalBaseUrl !== undefined ? patch.externalBaseUrl : (current?.externalBaseUrl ?? null);
  const timeoutMs = patch.timeoutMs ?? current?.timeoutMs ?? 15_000;
  const maxAttempts = patch.maxAttempts ?? current?.maxAttempts ?? 8;
  const rateLimitsJson =
    patch.rateLimits !== undefined ? JSON.stringify(patch.rateLimits) : (current?.rateLimitsJson ?? null);

  let passwordEnc: string | null;
  let passwordChanged = false;
  if (patch.clearPassword === true) {
    passwordEnc = null;
    passwordChanged = current?.passwordEnc !== null && current?.passwordEnc !== undefined;
  } else if (patch.password !== undefined) {
    if (ctx.secretKey === undefined) return invalid("secret key is not configured; cannot store an SMTP password");
    passwordEnc = encryptSecret(ctx.secretKey, patch.password);
    passwordChanged = true;
  } else {
    passwordEnc = current?.passwordEnc ?? null;
  }

  // Coherence: username and a stored password are both-or-neither (SMTP auth).
  const hasUser = username !== null && username !== "";
  const hasPass = passwordEnc !== null;
  if (hasUser !== hasPass) return invalid("username and password must be set together");
  // An enabled channel needs the essentials to actually send.
  if (enabled) {
    if (host === null) return invalid("an enabled email channel requires an SMTP host");
    if (fromAddress === null) return invalid("an enabled email channel requires a from address");
    if (externalBaseUrl === null) return invalid("an enabled email channel requires an external base URL");
  }

  const next: SmtpConfigRow = {
    enabled,
    host,
    port,
    tls,
    username: username === "" ? null : username,
    passwordEnc,
    fromAddress,
    replyTo,
    externalBaseUrl,
    timeoutMs,
    maxAttempts,
    rateLimitsJson,
    source: "ui",
    revision: current?.revision ?? 0,
    updatedAt: now(ctx),
    updatedBy: ctx.actor ?? "anonymous",
  };

  const changed = current === null || !safeFieldsEqual(current, next) || passwordChanged;
  if (changed) next.revision = (current?.revision ?? 0) + 1;
  else next.updatedAt = current.updatedAt; // no-op save: don't churn the timestamp/revision

  const saved = await ctx.store.putSmtpConfig(next);
  if (changed) {
    // Hot-apply to the running delivery worker (no restart).
    ctx.smtpApply?.(saved);
    await recordAudit(ctx, "smtp_config.update", "smtp_config", {
      enabled: saved.enabled,
      host: saved.host === null ? null : `${saved.host}:${saved.port}`,
      hasAuth: saved.passwordEnc !== null,
      revision: saved.revision,
    });
  }
  return ok(toDto(saved));
}

export async function deleteSmtpConfig(ctx: ServiceContext): Promise<ServiceResult<SmtpConfigDto>> {
  const current = await ctx.store.getSmtpConfig();
  if (current !== null && current.source === "file")
    return forbidden("email delivery is managed by the config file and cannot be deleted here");

  const next: SmtpConfigRow = {
    enabled: false,
    host: null,
    port: 587,
    tls: "starttls",
    username: null,
    passwordEnc: null,
    fromAddress: null,
    replyTo: null,
    externalBaseUrl: null,
    timeoutMs: 15_000,
    maxAttempts: 8,
    rateLimitsJson: null,
    source: "ui",
    revision: (current?.revision ?? 0) + 1,
    updatedAt: now(ctx),
    updatedBy: ctx.actor ?? "anonymous",
  };
  const saved = await ctx.store.putSmtpConfig(next);
  ctx.smtpApply?.(saved);
  await recordAudit(ctx, "smtp_config.delete", "smtp_config", { revision: saved.revision });
  return ok(toDto(saved));
}
