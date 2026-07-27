/**
 * Apply the config file at runtime (boot and reload). The file is authoritative:
 * its `operational` section is applied live through the same path the `PATCH
 * /api/config` route uses, and its `resources` section is reconciled into the
 * store. Infra/security changes are reported as restart-required, not applied live.
 *
 * Reload is non-fatal: a malformed file logs an error and keeps the prior good
 * config, so a typo can never take down a running control plane.
 */
import {
  applyFileOperationalConfig,
  applySchedulingConfig,
  loadServerConfigFile,
  reconcileResources,
  type ConfigApplies,
  type Logger,
  type OperationalDefaults,
  type ReconcileReport,
  type ServiceContext,
} from "@flowwright/control-plane";
import { operationalToUpdateConfig, parseUpdateConfigRequest, type ServerConfigFile } from "@flowwright/api-contract";

/** Synthetic actor recorded in the audit log for file-driven changes. */
export const CONFIG_ACTOR = "config:reconcile";

export interface ConfigRuntimeDeps {
  configFilePath: string;
  /** Read service context (store + secretKey + env + genId); actor is overridden. */
  ctx: ServiceContext;
  /** Live objects to reconfigure (limiter/logger/queue). Empty at boot (none built yet). */
  applies: ConfigApplies;
  /** Env/boot defaults a cleared file override reverts to. */
  defaults: OperationalDefaults;
  env: NodeJS.ProcessEnv;
  logger: Logger;
}

export interface ReloadResult {
  ok: boolean;
  error?: string;
  /** The operational section was (re)applied. */
  operationalApplied: boolean;
  reconcile?: ReconcileReport;
  /** Infra/security fields present in the file — file-managed, effective only at restart. */
  restartRequired: string[];
}

function restartRequiredFields(file: ServerConfigFile | null): string[] {
  const out: string[] = [];
  if (file === null) return out;
  // Note: security.authMode is applied live (it's a runtime-editable knob), so it
  // is NOT restart-required.
  if (file.infra?.port !== undefined) out.push("infra.port");
  if (file.security?.secretKey !== undefined) out.push("security.secretKey");
  if (file.security?.webhookSecret !== undefined) out.push("security.webhookSecret");
  if (file.security?.metricsToken !== undefined) out.push("security.metricsToken");
  // Reconciled at boot only (see the server's main.ts) — reload does not rebuild
  // the SMTP transport or the outbound context under live traffic. Reporting them
  // is the honest minimum: otherwise reload answers "nothing needs a restart"
  // while silently having applied none of it.
  if (file.notifications?.email !== undefined) out.push("notifications.email");
  if (file.infra?.outboundProxy !== undefined) out.push("infra.outboundProxy");
  if (file.database !== undefined) out.push("database");
  if (file.artifacts !== undefined) out.push("artifacts");
  return out;
}

/**
 * Apply the file's operational + resources sections. Used for both the boot pass
 * (with empty `applies` — values land in the store and the host reads them at
 * construction) and SIGHUP / `POST /api/admin/reload` (with live `applies`).
 */
export async function applyServerConfigFile(deps: ConfigRuntimeDeps): Promise<ReloadResult> {
  const loaded = loadServerConfigFile(deps.configFilePath);
  if (!loaded.ok) {
    deps.logger.error("config.reload.failed", { path: deps.configFilePath, msg: loaded.error.error });
    return { ok: false, error: loaded.error.error, operationalApplied: false, restartRequired: [] };
  }
  const file = loaded.value;
  if (file === null) return { ok: true, operationalApplied: false, restartRequired: [] };

  const ctx: ServiceContext = { ...deps.ctx, actor: CONFIG_ACTOR };

  // Operational (+ authMode from security): authoritative — declared keys are
  // re-stamped as file-managed, previously file-owned keys it no longer declares
  // revert to env/default. authMode is runtime-editable, so it flows through here too.
  const opInput = operationalToUpdateConfig(file.operational ?? {});
  if (file.security?.authMode !== undefined) opInput.authMode = file.security.authMode;
  if (file.security?.mfaPolicy !== undefined) opInput.mfaPolicy = file.security.mfaPolicy;
  if (file.security?.registrationMode !== undefined) opInput.registrationMode = file.security.registrationMode;
  // infra.externalBaseUrl is a runtime-editable knob: route it through the
  // authoritative file path so a file value re-stamps + wins over a UI override on reload.
  if (file.infra?.externalBaseUrl !== undefined) opInput.externalBaseUrl = file.infra.externalBaseUrl;
  const op = parseUpdateConfigRequest(opInput);
  if (op.ok) await applyFileOperationalConfig(ctx, op.value, deps.applies, deps.defaults);
  else deps.logger.error("config.reload.operational", { msg: op.error.error });

  // Fleet-aware scheduling: stamp specialized-set + pool quotas into meta.
  applySchedulingConfig(ctx.store, file.scheduling);

  const reconcile = await reconcileResources(ctx, file.resources, deps.env, deps.logger);
  for (const w of reconcile.warnings) deps.logger.warn("config.reconcile.warning", { msg: w });

  return { ok: true, operationalApplied: op.ok, reconcile, restartRequired: restartRequiredFields(file) };
}
