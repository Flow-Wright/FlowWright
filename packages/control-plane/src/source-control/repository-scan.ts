/**
 * Auto-onboarding scan — the org discovery engine.
 * For an installation with discovery enabled, reconcile ONE managed project per repo:
 * if the pipeline file is present at any branch tip (or any open PR head), ensure the
 * repo's managed project + repo-level link exist; when the file is present nowhere, archive
 * that project (history is kept). Per-branch/per-PR run gating happens at event time
 * (consumeSourceControlEvent), so the repo project spans every branch and PR. Idempotent and
 * non-throwing per repo; a branch/PR cap keeps API cost bounded. Only `managed` links are
 * ever touched — manual links are untouched.
 */
import type { ProviderInstallationRow } from "@flowwright/runtime";
import { createProject, recordAudit, type ServiceContext } from "../services/index.js";
import { syncRepositories } from "../provider-installations.js";
import { resolveInstallationAuth } from "./installation-auth.js";
import { matchesAny } from "./trigger-policy.js";

/** Bound per-repo branch discovery so a repo with thousands of branches can't stall a scan. */
const MAX_BRANCHES_PER_REPO = 50;
/** Bound per-repo PR discovery the same way (a repo can have many open PRs). */
const MAX_PRS_PER_REPO = 50;
const DEFAULT_PIPELINE_PATH = "pipeline.ts";

/** The repo project spans all branches + PRs; per-ref gating is enforced at event time. */
const REPO_WIDE_TRIGGERS = { push: { branches: ["**"] }, pullRequest: { actions: ["opened", "synchronize", "reopened"] } };

export interface ScanReport {
  created: number;
  archived: number;
  skipped: number;
  warnings: string[];
}

/** Options to scope a scan to one repo (and optionally one branch/PR) — the webhook path
 * re-evaluates just the pushed `(repo, branch)` or PR; the reconciler scans everything. A
 * branch/PR-scoped scan only ensures the repo project EXISTS (it never archives, since it
 * can't see the whole repo). */
export interface ScanOptions {
  repositoryId?: string;
  branch?: string;
  changeNumber?: number;
}

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

/** Archive a managed repo project (keep history) + silence its triggers. */
async function archiveRepoProject(ctx: ServiceContext, projectId: string): Promise<void> {
  await ctx.store.setProjectArchived(projectId, true);
  await ctx.store.setProjectRepositoryLinkTriggers(projectId, null, now(ctx));
}

/**
 * Scan an installation and reconcile its managed repo-projects against the repos'
 * pipeline-file presence (across branches + open PR heads).
 */
export async function scanInstallation(ctx: ServiceContext, installationId: string, opts: ScanOptions = {}): Promise<ScanReport> {
  const report: ScanReport = { created: 0, archived: 0, skipped: 0, warnings: [] };
  const installation = await ctx.store.getProviderInstallation(installationId);
  if (installation === null) { report.warnings.push("installation not found"); return report; }
  // Branch discovery and PR discovery are independent opt-ins; skip only if both are off.
  if (!installation.autoScanEnabled && !installation.discoverPullRequests) return report;
  const registry = ctx.providerRegistry;
  if (registry === undefined || !registry.has(installation.configId)) { report.warnings.push("provider unavailable"); return report; }
  const adapter = registry.get(installation.configId);
  if (!adapter.capabilities().fileDiscovery) { report.warnings.push("provider lacks file discovery"); return report; }
  const branchPassEnabled = installation.autoScanEnabled;
  const prPassEnabled = installation.discoverPullRequests && adapter.capabilities().pullRequestDiscovery && typeof adapter.listPullRequests === "function";

  const pipelinePath = installation.pipelinePath ?? DEFAULT_PIPELINE_PATH;
  const branchFilter = installation.branchFilter;
  const auth = await resolveInstallationAuth(ctx, installation);
  const scoped = opts.repositoryId !== undefined; // a scoped scan never prunes the whole org
  // A branch/PR-scoped scan sees only one ref — it may create the project but must not archive.
  const comprehensive = opts.branch === undefined && opts.changeNumber === undefined;

  // Repos to scan: one (scoped) or all persisted (already synced by syncRepositories).
  let repos;
  if (!scoped) {
    repos = await ctx.store.listInstallationRepositories(installationId, { limit: 1000 });
  } else {
    let scopedRepo = await ctx.store.getProviderRepository(installationId, opts.repositoryId!);
    if (scopedRepo === null) {
      // Unknown repo — e.g. a brand-new repo under an "all repositories" install whose push
      // arrived before the hourly reconciler synced it. Discover it now, then retry once.
      await syncRepositories(ctx, registry, installationId, installation.configId, installation.providerInstallationId, installation.baseUrl, auth);
      scopedRepo = await ctx.store.getProviderRepository(installationId, opts.repositoryId!);
    }
    repos = scopedRepo !== null ? [scopedRepo] : [];
  }

  // Existing managed repo-links, keyed by repo id (one managed link per repo). The baseline
  // for create/keep/archive decisions.
  const managed = new Map<string, { projectId: string }>();
  for (const link of await ctx.store.listLinksForInstallation(installationId)) {
    if (link.managed) managed.set(link.providerRepositoryId, { projectId: link.projectId });
  }
  const processed = new Set<string>(); // repo ids seen this scan (so prune skips them)

  for (const repo of repos) {
    try {
      processed.add(repo.providerRepositoryId);
      // Does the pipeline file exist at any branch tip (or, if enabled, any open PR head)?
      let present = false;
      if (branchPassEnabled) {
        let branches = await adapter.listBranches(installation.providerInstallationId, installation.baseUrl, repo.providerRepositoryId, auth);
        if (branchFilter !== null && branchFilter !== "") branches = branches.filter((b) => matchesAny(b.name, branchFilter.split(",").map((s) => s.trim()).filter(Boolean)));
        if (opts.branch !== undefined) branches = branches.filter((b) => b.name === opts.branch);
        branches = branches.slice(0, MAX_BRANCHES_PER_REPO);
        for (const br of branches) {
          if (await adapter.pathExistsAtRef(installation.providerInstallationId, installation.baseUrl, repo.providerRepositoryId, pipelinePath, br.name, auth)) { present = true; break; }
        }
      }
      if (!present && prPassEnabled) {
        let prs = await adapter.listPullRequests!(installation.providerInstallationId, installation.baseUrl, repo.providerRepositoryId, auth);
        prs = prs.filter((pr) => !pr.fork); // fork PRs are blocked by fork-trust anyway
        if (opts.changeNumber !== undefined) prs = prs.filter((pr) => pr.number === opts.changeNumber);
        prs = prs.slice(0, MAX_PRS_PER_REPO);
        for (const pr of prs) {
          if (await adapter.pathExistsAtRef(installation.providerInstallationId, installation.baseUrl, repo.providerRepositoryId, pipelinePath, pr.headSha, auth)) { present = true; break; }
        }
      }

      const existing = managed.get(repo.providerRepositoryId);
      if (present) {
        if (existing === undefined) {
          const created = await createProject(ctx, { workspaceId: installation.workspaceId, name: repo.name, repo: repo.cloneUrl, file: pipelinePath });
          if (!created.ok) { report.warnings.push(`create ${repo.fullName}: ${created.error.message}`); continue; }
          await ctx.store.createProjectRepositoryLink({ projectId: created.value.id, workspaceId: installation.workspaceId, installationId, providerRepositoryId: repo.providerRepositoryId, defaultBranch: null, pipelinePath, triggers: REPO_WIDE_TRIGGERS, branch: null, managed: true, lastScanSha: null, createdAt: now(ctx) });
          report.created += 1;
        } else {
          // Still qualifies — re-enable if it had been archived.
          const project = await ctx.store.getProject(existing.projectId);
          if (project?.archived === true) {
            await ctx.store.setProjectArchived(existing.projectId, false);
            await ctx.store.setProjectRepositoryLinkTriggers(existing.projectId, REPO_WIDE_TRIGGERS, now(ctx));
          } else {
            report.skipped += 1;
          }
        }
      } else if (existing !== undefined && comprehensive) {
        // File present on no branch / PR head anywhere in the repo → archive its project.
        await archiveRepoProject(ctx, existing.projectId);
        report.archived += 1;
      }
    } catch (e) {
      report.warnings.push(`scan ${repo.fullName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Prune (full scans only): a managed repo project whose repo vanished from the installation.
  if (!scoped) {
    for (const [repoId, m] of managed) {
      if (processed.has(repoId)) continue;
      await archiveRepoProject(ctx, m.projectId);
      report.archived += 1;
    }
  }

  await ctx.store.touchProviderInstallationScan(installationId, now(ctx));
  await recordAudit(ctx, "sourcecontrol.scan", installationId, { created: report.created, archived: report.archived, skipped: report.skipped, ...(scoped ? { repositoryId: opts.repositoryId } : {}) }, installation.workspaceId);
  return report;
}

/** Whether an installation is eligible for a scan (branch or PR discovery on + provider
 * can discover files). */
export function scanEligible(ctx: ServiceContext, installation: ProviderInstallationRow): boolean {
  if (!installation.autoScanEnabled && !installation.discoverPullRequests) return false;
  const registry = ctx.providerRegistry;
  return registry !== undefined && registry.has(installation.configId) && registry.get(installation.configId).capabilities().fileDiscovery;
}
