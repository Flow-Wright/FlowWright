/**
 * Runtime-editable server config. Operationally safe knobs can be edited
 * without a restart; overrides persist in the key/value `MetaRepository` (no
 * migration) and take precedence over the env default. Infra (port, data dir) and
 * security (auth mode, secret key, tokens) stay env-only unless set in the config
 * file (see config-loader).
 *
 * Editable: artifact retention (quota / keep-per-project / max-age), per-client
 * rate limit, log level, and the in-process worker concurrency. Each is applied
 * live — retention is read at GC time; the rest reconfigure their live object
 * (limiter / logger / queue) via the `applies` hooks.
 *
 * **Provenance.** Each override records where it came from: `ui` (a `PATCH
 * /api/config`) or `file` (the config file, applied authoritatively at boot/reload).
 * The config file is authoritative — {@link applyFileOperationalConfig} re-stamps
 * the keys it declares and clears keys it previously owned but no longer declares,
 * so the committed file is the reproducible source of truth (UI edits revert on the
 * next reload).
 */
import type { MetaRepository } from "@flowwright/runtime";
import { parseUpdateConfigRequest, SUPPORTED_UI_LOCALES, type MfaPolicy, type RegistrationMode, type UiLocale, type UpdateConfigRequest } from "@flowwright/api-contract";
import type { AuthMode } from "./auth.js";
import type { RetentionPolicy } from "./gc.js";
import type { RateLimitOptions, RateLimiter } from "./rate-limit.js";
import type { LogLevel, Logger } from "./logger.js";
import type { RunQueue } from "./queue.js";
import { recordAudit, type ServiceContext, type ServiceError, type ServiceResult } from "./services/index.js";
import { ok, fail } from "./services/index.js";


const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_QUOTA_KEY = "config.retention.maxArtifactBytes";
const RETENTION_KEEP_KEY = "config.retention.keepPerProject";
const RETENTION_MAXAGE_KEY = "config.retention.maxAgeMs";
const RATE_LIMIT_KEY = "config.ratelimit";
const LOG_LEVEL_KEY = "config.logLevel";
const CONCURRENCY_KEY = "config.concurrency";
const AUTH_MODE_KEY = "config.authMode";
const MFA_POLICY_KEY = "config.mfaPolicy";
const REGISTRATION_MODE_KEY = "config.registrationMode";
const THEME_KEY = "config.ui.theme";
const ENFORCE_THEME_KEY = "config.ui.enforceTheme";
const DEFAULT_LOCALE_KEY = "config.ui.defaultLocale";
const DEFAULT_TIMEZONE_KEY = "config.ui.defaultTimezone";
const EXTERNAL_BASE_URL_KEY = "config.externalBaseUrl";
const ONBOARDING_DISMISSED_KEY = "config.onboardingDismissed";
const SOURCE_SUFFIX = ".source";
const LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);
const THEME_MODES = new Set<ThemeMode>(["light", "dark", "system"]);
const UI_LOCALES = new Set<UiLocale>(SUPPORTED_UI_LOCALES);
function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Every value key that carries a runtime override + provenance. */
const VALUE_KEYS = [RETENTION_QUOTA_KEY, RETENTION_KEEP_KEY, RETENTION_MAXAGE_KEY, RATE_LIMIT_KEY, LOG_LEVEL_KEY, CONCURRENCY_KEY, AUTH_MODE_KEY, MFA_POLICY_KEY, REGISTRATION_MODE_KEY, THEME_KEY, ENFORCE_THEME_KEY, DEFAULT_LOCALE_KEY, DEFAULT_TIMEZONE_KEY, EXTERNAL_BASE_URL_KEY] as const;

/** Normalize a public base URL to an absolute http(s) origin+path (trailing-slash
 * trimmed), or null when it isn't a usable http(s) URL. Mirrors the boot-time check. */
export function normalizeExternalBaseUrl(value: string | undefined | null): string | null {
  if (value === undefined || value === null || value === "") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.toString().replace(/\/+$/, "");
}

/** The effective public base URL: stored override (file/UI) over the boot value. */
export async function effectiveExternalBaseUrl(store: MetaRepository, bootValue: string | undefined): Promise<string | undefined> {
  const raw = await store.getMeta(EXTERNAL_BASE_URL_KEY);
  return raw !== null && raw !== "" ? raw : bootValue;
}

/** Whether the optional first-run onboarding wizard has been dismissed instance-wide.
 * Purely a stored flag (no boot/env default) — false until an admin sets it. */
export async function effectiveOnboardingDismissed(store: MetaRepository): Promise<boolean> {
  return (await store.getMeta(ONBOARDING_DISMISSED_KEY)) === "1";
}

/** Where an effective config value came from. */
export type ConfigSource = "file" | "ui" | "env";

/** The web UI colour theme; `system` follows the viewer's OS preference. */
export type ThemeMode = "light" | "dark" | "system";

/** A numeric override: stored value wins (">0" = the value, "0" = unset/unlimited);
 * no stored value falls back to env. */
async function effNum(store: MetaRepository, key: string, envVal: number | undefined): Promise<number | undefined> {
  const raw = await store.getMeta(key);
  if (raw === null) return envVal;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The effective retention policy: per-dimension overrides over the env policy. */
export async function effectiveRetentionPolicy(store: MetaRepository, env: RetentionPolicy): Promise<RetentionPolicy> {
  const keepPerProject = await effNum(store, RETENTION_KEEP_KEY, env.keepPerProject);
  const maxAgeMs = await effNum(store, RETENTION_MAXAGE_KEY, env.maxAgeMs);
  const maxArtifactBytes = await effNum(store, RETENTION_QUOTA_KEY, env.maxArtifactBytes);
  return {
    ...(keepPerProject !== undefined ? { keepPerProject } : {}),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
    ...(maxArtifactBytes !== undefined ? { maxArtifactBytes } : {}),
  };
}

/** The effective per-client rate limit: stored override (or "off") over env. */
export async function effectiveRateLimit(store: MetaRepository, envOpts: RateLimitOptions | undefined): Promise<RateLimitOptions | undefined> {
  const raw = await store.getMeta(RATE_LIMIT_KEY);
  if (raw === null) return envOpts;
  if (raw === "off") return undefined;
  try {
    const v = JSON.parse(raw) as { limit?: unknown; windowMs?: unknown };
    if (typeof v.limit === "number" && v.limit > 0) {
      return { limit: v.limit, windowMs: typeof v.windowMs === "number" && v.windowMs > 0 ? v.windowMs : 60_000 };
    }
  } catch {
    /* fall through to disabled */
  }
  return undefined;
}

/** The effective log level: stored override over env. */
export async function effectiveLogLevel(store: MetaRepository, envLevel: LogLevel): Promise<LogLevel> {
  const raw = await store.getMeta(LOG_LEVEL_KEY);
  return raw !== null && LOG_LEVELS.has(raw as LogLevel) ? (raw as LogLevel) : envLevel;
}

/** The effective in-process worker concurrency: stored override over env. */
export async function effectiveConcurrency(store: MetaRepository, envConcurrency: number): Promise<number> {
  const raw = await store.getMeta(CONCURRENCY_KEY);
  if (raw === null) return envConcurrency;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : envConcurrency;
}

/** The effective auth mode: stored override (file/UI) over the env/boot mode. This
 * is what makes auth enforcement runtime-toggleable. */
export async function effectiveAuthMode(store: MetaRepository, envMode: AuthMode): Promise<AuthMode> {
  const raw = await store.getMeta(AUTH_MODE_KEY);
  return raw === "required" || raw === "disabled" ? raw : envMode;
}

/** The effective MFA policy: stored override (file/UI) over the env/boot default. */
export async function effectiveMfaPolicy(store: MetaRepository, envPolicy: MfaPolicy): Promise<MfaPolicy> {
  const raw = await store.getMeta(MFA_POLICY_KEY);
  return raw === "optional" || raw === "required_privileged" || raw === "required_all" ? raw : envPolicy;
}

/** The effective self-service registration mode: stored override (file/UI)
 * over the env/boot default. Read per-request so closing takes effect immediately. */
export async function effectiveRegistrationMode(store: MetaRepository, envMode: RegistrationMode): Promise<RegistrationMode> {
  const raw = await store.getMeta(REGISTRATION_MODE_KEY);
  return raw === "open" || raw === "closed" ? raw : envMode;
}

/** The effective default web theme: stored override (file/UI) over the boot default. */
export async function effectiveTheme(store: MetaRepository, envTheme: ThemeMode): Promise<ThemeMode> {
  const raw = await store.getMeta(THEME_KEY);
  return raw !== null && THEME_MODES.has(raw as ThemeMode) ? (raw as ThemeMode) : envTheme;
}

/** Whether the default theme is enforced (per-user switching disabled): stored
 * override over the boot default. */
export async function effectiveEnforceTheme(store: MetaRepository, envEnforce: boolean): Promise<boolean> {
  const raw = await store.getMeta(ENFORCE_THEME_KEY);
  return raw === "true" ? true : raw === "false" ? false : envEnforce;
}

export async function effectiveDefaultLocale(store: MetaRepository, bootLocale: UiLocale): Promise<UiLocale> {
  const raw = await store.getMeta(DEFAULT_LOCALE_KEY);
  return raw !== null && UI_LOCALES.has(raw as UiLocale) ? (raw as UiLocale) : bootLocale;
}

export async function effectiveDefaultTimezone(store: MetaRepository, bootTimezone: string | null): Promise<string | null> {
  const raw = await store.getMeta(DEFAULT_TIMEZONE_KEY);
  return raw !== null && isValidTimeZone(raw) ? raw : bootTimezone;
}

/** Provenance of a single override key: `file`/`ui` when stamped, else `env`. A
 * value present without a stamp predates provenance and is reported as `ui` (its
 * only prior writer was the `PATCH /api/config` route). */
async function sourceOf(store: MetaRepository, valueKey: string): Promise<ConfigSource> {
  const src = await store.getMeta(valueKey + SOURCE_SUFFIX);
  if (src === "file" || src === "ui") return src;
  return (await store.getMeta(valueKey)) !== null ? "ui" : "env";
}

/** Provenance for each editable knob, for the `GET /api/config` summary. */
export interface ConfigSources {
  authMode: ConfigSource;
  mfaPolicy: ConfigSource;
  registrationMode: ConfigSource;
  logLevel: ConfigSource;
  concurrency: ConfigSource;
  rateLimit: ConfigSource;
  retentionArtifactQuotaBytes: ConfigSource;
  retentionKeepPerProject: ConfigSource;
  retentionMaxAgeDays: ConfigSource;
  theme: ConfigSource;
  enforceTheme: ConfigSource;
  defaultLocale: ConfigSource;
  defaultTimezone: ConfigSource;
  externalBaseUrl: ConfigSource;
}

export async function serverConfigSources(store: MetaRepository): Promise<ConfigSources> {
  const [authMode, mfaPolicy, registrationMode, logLevel, concurrency, rateLimit, retentionArtifactQuotaBytes, retentionKeepPerProject, retentionMaxAgeDays, theme, enforceTheme, defaultLocale, defaultTimezone, externalBaseUrl] = await Promise.all([
    sourceOf(store, AUTH_MODE_KEY),
    sourceOf(store, MFA_POLICY_KEY),
    sourceOf(store, REGISTRATION_MODE_KEY),
    sourceOf(store, LOG_LEVEL_KEY),
    sourceOf(store, CONCURRENCY_KEY),
    sourceOf(store, RATE_LIMIT_KEY),
    sourceOf(store, RETENTION_QUOTA_KEY),
    sourceOf(store, RETENTION_KEEP_KEY),
    sourceOf(store, RETENTION_MAXAGE_KEY),
    sourceOf(store, THEME_KEY),
    sourceOf(store, ENFORCE_THEME_KEY),
    sourceOf(store, DEFAULT_LOCALE_KEY),
    sourceOf(store, DEFAULT_TIMEZONE_KEY),
    sourceOf(store, EXTERNAL_BASE_URL_KEY),
  ]);
  return {
    authMode,
    mfaPolicy,
    registrationMode,
    logLevel,
    concurrency,
    rateLimit,
    retentionArtifactQuotaBytes,
    retentionKeepPerProject,
    retentionMaxAgeDays,
    theme,
    enforceTheme,
    defaultLocale,
    defaultTimezone,
    externalBaseUrl,
  };
}

/** Live objects a config change may reconfigure so it takes effect immediately. */
export interface ConfigApplies {
  limiter?: RateLimiter;
  logger?: Logger;
  queue?: RunQueue;
  /** Set the live public base URL on the shared context. */
  setExternalBaseUrl?: (value: string | undefined) => void;
}

/** The env/boot defaults a live object reverts to when a file override is cleared. */
export interface OperationalDefaults {
  logLevel: LogLevel;
  concurrency: number;
  rateLimit?: RateLimitOptions;
  /** Boot public base URL (no env fallback → typically undefined). */
  externalBaseUrl?: string;
}

async function stamp(store: MetaRepository, key: string, value: string, source: ConfigSource): Promise<void> {
  await store.setMeta(key, value);
  await store.setMeta(key + SOURCE_SUFFIX, source);
}

/**
 * Persist, audit, and live-apply an operational-config change, stamping each
 * touched key with its provenance. Returns the value keys it touched (used by the
 * file path to compute what it now owns). Shared by the `PATCH /api/config` route
 * (`source: "ui"`) and the config file (`source: "file"`).
 */
export async function applyOperationalConfig(
  ctx: ServiceContext,
  cfg: UpdateConfigRequest,
  applies: ConfigApplies,
  source: ConfigSource,
): Promise<string[]> {
  const touched: string[] = [];
  const { retention, rateLimit, logLevel, concurrency, authMode, mfaPolicy, registrationMode, ui, externalBaseUrl, onboardingDismissed } = cfg;

  if (authMode !== undefined) {
    // No live object to reconfigure: the auth provider reads the effective mode
    // per request, so persisting the override flips enforcement immediately.
    await stamp(ctx.store, AUTH_MODE_KEY, authMode, source);
    touched.push(AUTH_MODE_KEY);
    await recordAudit(ctx, "config.update", "authMode", { authMode, source });
  }

  if (mfaPolicy !== undefined) {
    // Policy is read per request from the effective value, so persisting flips it
    // immediately (covered sessions become enrollment-restricted on next request).
    await stamp(ctx.store, MFA_POLICY_KEY, mfaPolicy, source);
    touched.push(MFA_POLICY_KEY);
    await recordAudit(ctx, "security.mfa_policy", "mfaPolicy", { mfaPolicy, source });
  }

  if (registrationMode !== undefined) {
    // Read per request by the register service, so persisting flips it immediately.
    // Closing does not revoke accounts/sessions created while it was open.
    await stamp(ctx.store, REGISTRATION_MODE_KEY, registrationMode, source);
    touched.push(REGISTRATION_MODE_KEY);
    await recordAudit(ctx, "config.registration", "registrationMode", { registrationMode, source });
  }

  if (externalBaseUrl !== undefined) {
    // Mutates the shared ServiceContext live via `applies.setExternalBaseUrl`:
    // provider callback/webhook URLs + run links read `ctx.externalBaseUrl` per request.
    if (externalBaseUrl === null) {
      await ctx.store.deleteMeta(EXTERNAL_BASE_URL_KEY);
      await ctx.store.deleteMeta(EXTERNAL_BASE_URL_KEY + SOURCE_SUFFIX);
      applies.setExternalBaseUrl?.(undefined);
      await recordAudit(ctx, "config.update", "externalBaseUrl", { cleared: true, source });
    } else {
      const normalized = normalizeExternalBaseUrl(externalBaseUrl);
      if (normalized !== null) {
        await stamp(ctx.store, EXTERNAL_BASE_URL_KEY, normalized, source);
        touched.push(EXTERNAL_BASE_URL_KEY);
        applies.setExternalBaseUrl?.(normalized);
        await recordAudit(ctx, "config.update", "externalBaseUrl", { source });
      }
    }
  }

  if (retention !== undefined) {
    const setNum = async (key: string, v: number | null | undefined): Promise<void> => {
      if (v !== undefined) {
        await stamp(ctx.store, key, v === null || v <= 0 ? "0" : String(Math.floor(v)), source);
        touched.push(key);
      }
    };
    await setNum(RETENTION_QUOTA_KEY, retention.artifactQuotaBytes);
    await setNum(RETENTION_KEEP_KEY, retention.keepPerProject);
    if (retention.maxAgeDays !== undefined) {
      await stamp(ctx.store, RETENTION_MAXAGE_KEY, retention.maxAgeDays === null || retention.maxAgeDays <= 0 ? "0" : String(Math.floor(retention.maxAgeDays * DAY_MS)), source);
      touched.push(RETENTION_MAXAGE_KEY);
    }
    await recordAudit(ctx, "config.update", "retention", { ...retention, source });
  }

  if (rateLimit !== undefined) {
    await stamp(ctx.store, RATE_LIMIT_KEY, rateLimit === null ? "off" : JSON.stringify({ limit: rateLimit.limit, windowMs: rateLimit.windowMs }), source);
    applies.limiter?.reconfigure(rateLimit === null ? undefined : { limit: rateLimit.limit, windowMs: rateLimit.windowMs });
    touched.push(RATE_LIMIT_KEY);
    await recordAudit(ctx, "config.update", "ratelimit", rateLimit === null ? { enabled: false, source } : { ...rateLimit, source });
  }

  if (logLevel !== undefined) {
    await stamp(ctx.store, LOG_LEVEL_KEY, logLevel, source);
    applies.logger?.setLevel(logLevel);
    touched.push(LOG_LEVEL_KEY);
    await recordAudit(ctx, "config.update", "logLevel", { logLevel, source });
  }

  if (concurrency !== undefined) {
    await stamp(ctx.store, CONCURRENCY_KEY, String(concurrency), source);
    applies.queue?.setConcurrency(concurrency);
    touched.push(CONCURRENCY_KEY);
    await recordAudit(ctx, "config.update", "concurrency", { concurrency, source });
  }

  if (ui !== undefined) {
    // Theme has no live object — the web app reads the effective values from
    // `GET /api/config`; persisting the override is enough.
    if (ui.defaultTheme !== undefined) {
      await stamp(ctx.store, THEME_KEY, ui.defaultTheme, source);
      touched.push(THEME_KEY);
    }
    if (ui.enforceTheme !== undefined) {
      await stamp(ctx.store, ENFORCE_THEME_KEY, ui.enforceTheme ? "true" : "false", source);
      touched.push(ENFORCE_THEME_KEY);
    }
    if (ui.defaultLocale !== undefined) {
      await stamp(ctx.store, DEFAULT_LOCALE_KEY, ui.defaultLocale, source);
      touched.push(DEFAULT_LOCALE_KEY);
    }
    if (ui.defaultTimezone !== undefined) {
      // Nullable + no live object (web reads the effective value from GET /api/config).
      if (ui.defaultTimezone === null || ui.defaultTimezone === "") {
        await ctx.store.deleteMeta(DEFAULT_TIMEZONE_KEY);
        await ctx.store.deleteMeta(DEFAULT_TIMEZONE_KEY + SOURCE_SUFFIX);
      } else if (isValidTimeZone(ui.defaultTimezone)) {
        await stamp(ctx.store, DEFAULT_TIMEZONE_KEY, ui.defaultTimezone, source);
        touched.push(DEFAULT_TIMEZONE_KEY);
      }
    }
    if (ui.defaultTheme !== undefined || ui.enforceTheme !== undefined || ui.defaultLocale !== undefined || ui.defaultTimezone !== undefined) {
      await recordAudit(ctx, "config.update", "theme", { ...ui, source });
    }
  }

  if (onboardingDismissed === true) {
    // One-time instance flag with no provenance/live object: the web app reads it
    // from `GET /api/config`. Only ever set (never re-armed via this path).
    await ctx.store.setMeta(ONBOARDING_DISMISSED_KEY, "1");
    await recordAudit(ctx, "config.update", "onboardingDismissed", { source });
  }

  return touched;
}

/** Revert a single value key to its env/default on the live objects. */
function revertToDefault(key: string, applies: ConfigApplies, defaults: OperationalDefaults): void {
  if (key === LOG_LEVEL_KEY) applies.logger?.setLevel(defaults.logLevel);
  else if (key === CONCURRENCY_KEY) applies.queue?.setConcurrency(defaults.concurrency);
  else if (key === RATE_LIMIT_KEY) applies.limiter?.reconfigure(defaults.rateLimit);
  else if (key === EXTERNAL_BASE_URL_KEY) applies.setExternalBaseUrl?.(defaults.externalBaseUrl);
  // retention has no live object — GC reads it fresh each sweep.
}

/**
 * Apply the config file's operational section *authoritatively* (config-as-code):
 * keys the file declares are (re)stamped as `file`-managed; keys it previously owned
 * (`source === "file"`) but no longer declares are cleared so they fall back to the
 * env/default. UI overrides (`source === "ui"`) on undeclared keys are left intact.
 */
export async function applyFileOperationalConfig(
  ctx: ServiceContext,
  cfg: UpdateConfigRequest,
  applies: ConfigApplies,
  defaults: OperationalDefaults,
): Promise<void> {
  const declared = new Set(await applyOperationalConfig(ctx, cfg, applies, "file"));
  for (const key of VALUE_KEYS) {
    if (declared.has(key)) continue;
    if ((await ctx.store.getMeta(key + SOURCE_SUFFIX)) === "file") {
      await ctx.store.deleteMeta(key);
      await ctx.store.deleteMeta(key + SOURCE_SUFFIX);
      revertToDefault(key, applies, defaults);
    }
  }
}

/** Apply an editable-config patch (settings:admin): persist overrides, audit, and
 * reconfigure live objects. Stamped as a UI-sourced override. */
export async function updateServerConfig(ctx: ServiceContext, body: unknown, applies: ConfigApplies = {}): Promise<ServiceResult<void>> {
  const parsed = parseUpdateConfigRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  await applyOperationalConfig(ctx, parsed.value, applies, "ui");
  return ok(undefined);
}
