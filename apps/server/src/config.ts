/**
 * Environment → typed config for the standalone control-plane server. Pure and
 * testable; {@link main} reads `process.env` and the cwd, everything else flows
 * from here.
 */
import { resolve } from "node:path";
import { parseLogLevel, resolveSecretRef, type AuthMode, type LogLevel } from "@flowwright/control-plane";
import { fail, ok, type MfaPolicy, type RegistrationMode, type Result, type ServerConfigFile } from "@flowwright/api-contract";

export interface ServerConfig {
  port: number;
  /** Absolute data directory holding `state.db` and `runs/`. */
  dataDir: string;
  /** Worker pool concurrency (0 delegates execution to `flow worker`). */
  workers: number;
  logLevel: LogLevel;
  authMode: AuthMode;
  /** Boot-default MFA policy; runtime-editable via meta override. */
  mfaPolicy: MfaPolicy;
  /** Boot-default self-service registration mode; runtime-editable via
   * meta override. `closed` is the hard default. */
  registrationMode: RegistrationMode;
  webhookSecret?: string;
  /** Dedicated Prometheus scrape token for `GET /api/metrics`. */
  metricsToken?: string;
  /** Resolved secret-key material from the config file's `security.secretKey`
   * indirection (env/file). Wins over `FW_SECRET_KEY` when present. */
  secretKey?: string;
}

function toInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

// Secure by default: anything other than an explicit `disabled` enforces auth.
function parseAuthMode(value: string | undefined): AuthMode {
  return value === "disabled" ? "disabled" : "required";
}

// `optional` is the upgrade/boot default: enabling the feature must not
// lock out an upgraded instance.
function parseMfaPolicy(value: string | undefined): MfaPolicy {
  return value === "required_privileged" || value === "required_all" ? value : "optional";
}

// Closed by default: opening self-registration must be an explicit opt-in, never
// inferred on a new or upgraded instance.
function parseRegistrationMode(value: string | undefined): RegistrationMode {
  return value === "open" ? "open" : "closed";
}

/** Resolve config from environment variables, rooted at `cwd`. */
export function parseServerConfig(env: NodeJS.ProcessEnv, cwd: string): ServerConfig {
  return {
    port: toInt(env.PORT ?? env.FW_SERVER_PORT, 4317),
    dataDir: resolve(cwd, env.FW_DATA_DIR ?? ".flowwright"),
    workers: toInt(env.FW_WORKERS, 2),
    logLevel: parseLogLevel(env.FW_LOG_LEVEL, "info"),
    authMode: parseAuthMode(env.FW_AUTH),
    mfaPolicy: parseMfaPolicy(env.FW_MFA_POLICY),
    registrationMode: parseRegistrationMode(env.FW_REGISTRATION_MODE),
    ...(env.FW_WEBHOOK_SECRET ? { webhookSecret: env.FW_WEBHOOK_SECRET } : {}),
    ...(env.FW_METRICS_TOKEN ? { metricsToken: env.FW_METRICS_TOKEN } : {}),
    ...(env.FW_SECRET_KEY ? { secretKey: env.FW_SECRET_KEY } : {}),
  };
}

/**
 * Merge the config file's infra/security over the env-derived base (the file is
 * authoritative). The operational and resources sections are applied elsewhere —
 * they need the open store and the live runtime objects. Secrets in the file are
 * indirections, resolved here to their values.
 *
 * `dataDir` is intentionally NOT settable from the file: the file lives *inside*
 * the data dir, so it must be known before the file can be read (env/flag only).
 */
export function mergeServerConfigFile(base: ServerConfig, file: ServerConfigFile, env: NodeJS.ProcessEnv): Result<ServerConfig> {
  const merged: ServerConfig = { ...base };
  if (file.infra?.port !== undefined) merged.port = file.infra.port;
  const sec = file.security;
  if (sec !== undefined) {
    // Note: `authMode` is NOT merged into the boot config here — it is a
    // runtime-editable knob applied through the meta/provenance path (so a UI
    // toggle reverts to the file value on reload). The boot mode stays env-only.
    for (const [field, ref] of [
      ["secretKey", sec.secretKey],
      ["webhookSecret", sec.webhookSecret],
      ["metricsToken", sec.metricsToken],
    ] as const) {
      if (ref === undefined) continue;
      const resolved = resolveSecretRef(ref, env);
      if (!resolved.ok) return fail(`security.${field}: ${resolved.error.error}`);
      merged[field] = resolved.value;
    }
  }
  return ok(merged);
}
