/**
 * Org-member → workspace-member mapping. A periodic sweep (plus on-connect and a
 * manual button — one function, three callers, mirroring the auto-onboarding scan)
 * that maps a connected org/group's members into the installation's workspace.
 *
 * Identity is matched by a **proven** provider user id (the OAuth account-link flow),
 * never by email and never by auto-creating users — an org member with no linked local
 * account is skipped and surfaced in the sync report. A membership the sync creates is
 * marked `managed` so a departing member is removed while manual grants are never touched
 * (the member analogue of `project_repository_links.managed`). Opt-in per installation
 * (`syncMembers`); a no-op unless the provider advertises `memberDiscovery`.
 */
import type { ProviderInstallationRow } from "@flowwright/runtime";
import { recordAudit, type ServiceContext } from "../services/index.js";
import { resolveInstallationAuth } from "./installation-auth.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // membership changes rarely
const DEFAULT_BATCH = 100;

export interface MemberSyncReport {
  /** Members matched to a local user and granted/updated membership. */
  mapped: number;
  /** Members with no linked local account (skipped — surfaced so an admin can act). */
  unmatched: number;
  /** Managed memberships removed because the member left the org. */
  removed: number;
  warnings: string[];
}

/** Map a provider member role to a workspace role. */
function toWorkspaceRole(role: "admin" | "member" | "guest"): string {
  return role === "admin" ? "workspace_admin" : role === "guest" ? "workspace_viewer" : "workspace_member";
}

/** Whether an installation is eligible for member sync (opt-in on + provider can list members). */
export function memberSyncEligible(ctx: ServiceContext, installation: ProviderInstallationRow): boolean {
  if (!installation.syncMembers) return false;
  const registry = ctx.providerRegistry;
  if (registry === undefined || !registry.has(installation.configId)) return false;
  const adapter = registry.get(installation.configId);
  return adapter.capabilities().memberDiscovery && typeof adapter.listOrgMembers === "function";
}

/**
 * Sync one installation's org members into its workspace. Idempotent: matched members
 * are upserted as managed grants; managed grants for departed members are removed; manual
 * grants are never touched.
 */
export async function syncInstallationMembers(ctx: ServiceContext, installationId: string): Promise<MemberSyncReport> {
  const report: MemberSyncReport = { mapped: 0, unmatched: 0, removed: 0, warnings: [] };
  const installation = await ctx.store.getProviderInstallation(installationId);
  if (installation === null) { report.warnings.push("installation not found"); return report; }
  if (!installation.syncMembers) return report; // sync is off for this installation
  const registry = ctx.providerRegistry;
  if (registry === undefined || !registry.has(installation.configId)) { report.warnings.push("provider unavailable"); return report; }
  const adapter = registry.get(installation.configId);
  if (!adapter.capabilities().memberDiscovery || typeof adapter.listOrgMembers !== "function") { report.warnings.push("provider lacks member discovery"); return report; }

  const auth = await resolveInstallationAuth(ctx, installation);
  const workspaceId = installation.workspaceId;
  let members;
  try {
    members = await adapter.listOrgMembers(installation.providerInstallationId, installation.baseUrl, installation.accountLogin, auth);
  } catch (e) {
    report.warnings.push(`list members: ${e instanceof Error ? e.message : String(e)}`);
    return report;
  }

  const mappedUserIds = new Set<string>();
  for (const member of members) {
    const identity = await ctx.store.findUserByExternalIdentity(installation.configId, member.providerUserId);
    if (identity === null) { report.unmatched += 1; continue; }
    mappedUserIds.add(identity.userId);
    const existing = await ctx.store.getWorkspaceMember(workspaceId, identity.userId);
    // A manual grant is authoritative — never downgrade it to a managed one.
    if (existing !== null && !existing.managed) continue;
    await ctx.store.setWorkspaceMember({ workspaceId, userId: identity.userId, role: toWorkspaceRole(member.role), createdAt: now(ctx), managed: true });
    report.mapped += 1;
  }

  // Removal: a managed membership whose member is no longer in the org list is removed.
  // Manual grants (managed === false) are never touched.
  for (const existing of await ctx.store.listWorkspaceMembers(workspaceId)) {
    if (existing.managed && !mappedUserIds.has(existing.userId)) {
      await ctx.store.removeWorkspaceMember(workspaceId, existing.userId);
      report.removed += 1;
    }
  }

  await recordAudit(ctx, "sourcecontrol.member-sync", installationId, { mapped: report.mapped, unmatched: report.unmatched, removed: report.removed }, workspaceId);
  return report;
}

export interface MemberSyncReconcilerOptions {
  ctx: ServiceContext;
  intervalMs?: number;
  batch?: number;
}

export interface MemberSyncReconciler {
  tick(now: number): Promise<void>;
  start(): void;
  stop(): void;
}

export function createMemberSyncReconciler(opts: MemberSyncReconcilerOptions): MemberSyncReconciler {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const batch = opts.batch ?? DEFAULT_BATCH;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function tick(): Promise<void> {
    if (opts.ctx.providerRegistry === undefined) return;
    // One replica syncs at a time (member sync drives provider API calls).
    await opts.ctx.store.withAdvisoryLock("scm:reconcile:members", async () => {
      for (const installation of await opts.ctx.store.listProviderInstallations({ limit: batch })) {
        if (!memberSyncEligible(opts.ctx, installation)) continue;
        try { await syncInstallationMembers(opts.ctx, installation.id); } catch { /* retried next tick */ }
      }
    });
  }

  return {
    tick,
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
