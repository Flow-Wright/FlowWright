/**
 * Commit-history backfill. A periodic sweep with two jobs: (a) pull recent commit
 * history for each tracked branch link, so the UI has commit metadata without
 * waiting on a run; (b) backfill commit metadata for run `git_sha`s that arrived
 * (e.g. via webhook) before their commit was fetched. Mirrors the other /3
 * reconcilers (`tick`/`start`/`stop`, injectable clock, per-item errors swallowed
 * so one bad repo/sha never stalls the sweep).
 */
import type { ServiceContext } from "../services/index.js";
import { resolveInstallationAuth } from "./installation-auth.js";
import type { ProviderInstallationRow } from "@flowwright/runtime";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_BATCH = 100;
const MISSING_SHA_BATCH = 25;

/** Fetch and upsert recent commit history for one link's tracked branch. */
async function syncLinkHistory(ctx: ServiceContext, installation: ProviderInstallationRow, link: { providerRepositoryId: string; branch: string | null }): Promise<void> {
  if (link.branch === null) return;
  const registry = ctx.providerRegistry;
  if (registry === undefined || !registry.has(installation.configId)) return;
  const adapter = registry.get(installation.configId);
  if (typeof adapter.listCommits !== "function") return;
  const auth = await resolveInstallationAuth(ctx, installation);
  const commits = await adapter.listCommits(installation.providerInstallationId, installation.baseUrl, link.providerRepositoryId, link.branch, auth);
  const at = now(ctx);
  await ctx.store.upsertCommits(commits.map((c) => ({
    providerRepositoryId: link.providerRepositoryId,
    sha: c.sha,
    message: c.message,
    authorName: c.authorName,
    authorEmail: c.authorEmail,
    authoredAt: c.authoredAt,
    fetchedAt: at,
  })));
}

/** Find the installation that owns a given provider repository id, by checking
 * each installation's known repositories.
 * ponytail: linear scan over installations — fine at reconciler batch sizes
 * (dozens of installations, 25 shas/tick); index by providerRepositoryId if
 * installation counts grow large. */
async function findInstallationForRepository(ctx: ServiceContext, installations: ProviderInstallationRow[], providerRepositoryId: string): Promise<ProviderInstallationRow | null> {
  for (const installation of installations) {
    if (await ctx.store.getProviderRepository(installation.id, providerRepositoryId) !== null) return installation;
  }
  return null;
}

/** Backfill commit metadata for run SHAs that have no `commits` row yet. A SHA the
 * provider can't find gets a tombstone row (empty message, null author/date) so it
 * isn't refetched every tick. */
async function backfillMissingRunShas(ctx: ServiceContext, installations: ProviderInstallationRow[]): Promise<void> {
  const registry = ctx.providerRegistry;
  if (registry === undefined) return;
  const at = now(ctx);
  for (const missing of await ctx.store.listRunShasMissingCommit(MISSING_SHA_BATCH)) {
    try {
      const installation = await findInstallationForRepository(ctx, installations, missing.providerRepositoryId);
      if (installation === null || !registry.has(installation.configId)) continue;
      const adapter = registry.get(installation.configId);
      if (typeof adapter.getCommit !== "function") continue;
      const auth = await resolveInstallationAuth(ctx, installation);
      const commit = await adapter.getCommit(installation.providerInstallationId, installation.baseUrl, missing.providerRepositoryId, missing.sha, auth);
      await ctx.store.upsertCommits([commit === null
        ? { providerRepositoryId: missing.providerRepositoryId, sha: missing.sha, message: "", authorName: null, authorEmail: null, authoredAt: null, fetchedAt: at }
        : { providerRepositoryId: missing.providerRepositoryId, sha: commit.sha, message: commit.message, authorName: commit.authorName, authorEmail: commit.authorEmail, authoredAt: commit.authoredAt, fetchedAt: at }]);
    } catch { /* retried next tick */ }
  }
}

export interface CommitBackfillReconcilerOptions {
  ctx: ServiceContext;
  intervalMs?: number;
  batch?: number;
}

export interface CommitBackfillReconciler {
  tick(now: number): Promise<void>;
  start(): void;
  stop(): void;
}

export function createCommitBackfillReconciler(opts: CommitBackfillReconcilerOptions): CommitBackfillReconciler {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const batch = opts.batch ?? DEFAULT_BATCH;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function tick(): Promise<void> {
    if (opts.ctx.providerRegistry === undefined) return;
    // One replica reconciles at a time (drives provider API calls).
    await opts.ctx.store.withAdvisoryLock("scm:reconcile:commits", async () => {
      const installations = await opts.ctx.store.listProviderInstallations({ limit: batch });
      for (const installation of installations) {
        for (const link of await opts.ctx.store.listLinksForInstallation(installation.id)) {
          if (link.branch === null) continue;
          try { await syncLinkHistory(opts.ctx, installation, link); } catch { /* retried next tick */ }
        }
      }
      await backfillMissingRunShas(opts.ctx, installations);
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
