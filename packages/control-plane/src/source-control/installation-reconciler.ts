/**
 * Installation reconciliation. A periodic sweep that refreshes each
 * provider installation to detect permission drift, suspension, and revocation, and
 * re-syncs its repositories (catching removed access). It records health on the
 * installation `state` so operators can diagnose + recover from the UI without
 * database edits. A transient refresh failure marks the installation `degraded`
 * (not revoked) so a blip doesn't disable a healthy integration. Mirrors the /3
 * reconcilers (`tick`/`start`/`stop`, injectable clock).
 */
import type { ProviderInstallationRow } from "@flowwright/runtime";
import { recordAudit, type ServiceContext } from "../services/index.js";
import { syncRepositories } from "../provider-installations.js";
import { resolveInstallationAuth } from "./installation-auth.js";
import { scanEligible, scanInstallation } from "./repository-scan.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // installations change rarely
const DEFAULT_BATCH = 100;

/** Reconcile one installation: refresh, apply health + permissions, re-sync repos. */
export async function reconcileInstallation(ctx: ServiceContext, installation: ProviderInstallationRow): Promise<void> {
  const registry = ctx.providerRegistry ?? null;
  if (registry === null || !registry.has(installation.configId)) return;
  const adapter = registry.get(installation.configId);

  const auth = await resolveInstallationAuth(ctx, installation);
  let normalized;
  try {
    normalized = await adapter.refreshInstallation(installation.providerInstallationId, installation.baseUrl, auth);
  } catch {
    // Transient/auth failure — mark degraded (recoverable), never auto-revoke.
    if (installation.state !== "degraded") {
      await ctx.store.setProviderInstallationState(installation.id, "degraded", now(ctx));
      await recordAudit(ctx, "provider.installation.update", installation.id, { provider: installation.provider, state: "degraded" }, installation.workspaceId);
    }
    return;
  }

  const state = normalized.state ?? "active";
  await ctx.store.updateProviderInstallation(installation.id, {
    accountLogin: normalized.accountLogin || installation.accountLogin,
    accountType: normalized.accountType || installation.accountType,
    avatarUrl: normalized.avatarUrl ?? installation.avatarUrl,
    state,
    permissions: normalized.permissions,
    repositorySelection: normalized.repositorySelection,
    updatedAt: now(ctx),
  });
  if (state !== installation.state) {
    await recordAudit(ctx, state === "suspended" ? "provider.installation.suspend" : "provider.installation.update", installation.id, { provider: installation.provider, state }, installation.workspaceId);
  }
  // A suspended/revoked installation can't sync; only re-sync a healthy one.
  if (state === "active") {
    await syncRepositories(ctx, registry, installation.id, installation.configId, installation.providerInstallationId, installation.baseUrl, auth);
    await recordAudit(ctx, "provider.installation.sync", installation.id, { provider: installation.provider, reconciled: true }, installation.workspaceId);
    // Auto-onboarding: re-scan for new repos and repos that gained/lost the pipeline file.
    // Re-read the row for the freshest scan config; best-effort.
    const fresh = await ctx.store.getProviderInstallation(installation.id);
    if (fresh !== null && scanEligible(ctx, fresh)) {
      try { await scanInstallation(ctx, installation.id); } catch { /* retried next tick */ }
    }
  }
}

export interface InstallationReconcilerOptions {
  ctx: ServiceContext;
  intervalMs?: number;
  batch?: number;
}

export interface InstallationReconciler {
  tick(now: number): Promise<void>;
  start(): void;
  stop(): void;
}

export function createInstallationReconciler(opts: InstallationReconcilerOptions): InstallationReconciler {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const batch = opts.batch ?? DEFAULT_BATCH;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function tick(at: number): Promise<void> {
    if (opts.ctx.providerRegistry === undefined) return;
    // One replica reconciles at a time — refreshes drive OAuth rotation, so
    // double-running would waste (serialized-but-real) provider calls.
    await opts.ctx.store.withAdvisoryLock("scm:reconcile:installation", async () => {
      // Opportunistically drop expired single-use install-state nonces.
      await opts.ctx.store.pruneInstallStateNonces(at);
      for (const installation of await opts.ctx.store.listProviderInstallations({ limit: batch })) {
        // One installation's failure (e.g. a missing/renamed provider config) must never crash the
        // sweep or the process — reconcile the rest and retry the failed one next tick.
        try {
          await reconcileInstallation(opts.ctx, installation);
        } catch { /* skip; retried next tick */ }
      }
    });
  }

  return {
    tick,
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => void tick(now(opts.ctx)), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
