/**
 * Retention garbage collection. Opt-in lifecycle management for stored run
 * data — never deletes anything unless a policy is configured. Pruning a run
 * removes its rows (across every table) and its on-disk directory (logs +
 * artifacts), so storage stays bounded without operators touching filesystems.
 *
 * Three independent limits, applied to *terminal* runs only (a queued/running
 * run is never pruned):
 * - keepPerProject: keep the N most-recent runs of each project.
 * - maxAgeMs: prune runs that finished longer ago than this.
 * - maxArtifactBytes: prune oldest runs until total artifact bytes fit.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { FileArtifactStore, FileLogStore, type ArtifactStore, type GcRunInfo, type LogStore, type RunStore } from "@flowwright/runtime";

export interface RetentionPolicy {
  keepPerProject?: number;
  maxAgeMs?: number;
  maxArtifactBytes?: number;
}

export interface GcReport {
  prunedRuns: number;
  freedBytes: number;
  runIds: string[];
}

/** True when any limit is set — otherwise GC is a no-op (deletion is opt-in). */
export function hasRetentionPolicy(p: RetentionPolicy): boolean {
  return (p.keepPerProject ?? 0) > 0 || p.maxAgeMs !== undefined || p.maxArtifactBytes !== undefined;
}

const isTerminal = (status: string): boolean => status !== "queued" && status !== "running";

/** Decide which runs to prune. Pure — no IO — so the policy is easy to test. */
export function planGc(
  inventory: GcRunInfo[],
  policy: RetentionPolicy,
  now: number,
  workspaceRetentionMs?: Map<string, number>,
): { runIds: string[]; freedBytes: number } {
  const terminal = inventory.filter((r) => isTerminal(r.status));
  const prune = new Set<string>();

  if (policy.keepPerProject !== undefined && policy.keepPerProject > 0) {
    const byProject = new Map<string, GcRunInfo[]>();
    for (const r of terminal) {
      if (r.projectId === null) continue; // count-based retention is per project
      const list = byProject.get(r.projectId) ?? [];
      list.push(r);
      byProject.set(r.projectId, list);
    }
    for (const runs of byProject.values()) {
      runs.sort((a, b) => b.startedAt - a.startedAt); // newest first
      for (const r of runs.slice(policy.keepPerProject)) prune.add(r.id);
    }
  }

  // Age-based retention with `instance < workspace` precedence: a run whose
  // workspace sets a retention window is pruned by *that* window (even if the
  // instance has none); otherwise the instance default applies. A run with neither
  // is never aged out — exactly the pre- behavior.
  for (const r of terminal) {
    const wsMs = r.workspaceId !== null && workspaceRetentionMs !== undefined ? workspaceRetentionMs.get(r.workspaceId) : undefined;
    const effective = wsMs ?? policy.maxAgeMs;
    if (effective !== undefined && (r.finishedAt ?? r.startedAt) < now - effective) prune.add(r.id);
  }

  if (policy.maxArtifactBytes !== undefined) {
    const survivors = terminal.filter((r) => !prune.has(r.id));
    let remaining = survivors.reduce((sum, r) => sum + r.artifactBytes, 0);
    if (remaining > policy.maxArtifactBytes) {
      for (const r of survivors.sort((a, b) => a.startedAt - b.startedAt)) {
        if (remaining <= policy.maxArtifactBytes) break;
        prune.add(r.id);
        remaining -= r.artifactBytes;
      }
    }
  }

  const freedBytes = terminal.filter((r) => prune.has(r.id)).reduce((sum, r) => sum + r.artifactBytes, 0);
  return { runIds: [...prune], freedBytes };
}

/** Execute the plan: drop each pruned run's artifacts (via the store), its local
 * log directory, and its rows. `artifactStore` defaults to the filesystem; a
 * remote store  deletes its own objects here. */
export async function runGc(store: RunStore, logsRoot: string, policy: RetentionPolicy, now: number = Date.now(), artifactStore?: ArtifactStore, logStore?: LogStore): Promise<GcReport> {
  const artifacts = artifactStore ?? new FileArtifactStore(logsRoot);
  const logs = logStore ?? new FileLogStore(logsRoot);
  // Per-workspace retention overrides: days → ms for workspaces that set one.
  const DAY_MS = 24 * 60 * 60 * 1000;
  const wsRetention = new Map<string, number>();
  for (const w of await store.listWorkspaces()) {
    if (w.retentionDays !== null && w.retentionDays > 0) wsRetention.set(w.id, w.retentionDays * DAY_MS);
  }
  // Expired inbox notifications and processed outbox events ride the same sweep.
  const NOTIFICATION_RETENTION_MS = 90 * DAY_MS;
  try {
    await store.pruneNotifications(now, NOTIFICATION_RETENTION_MS);
    // Orphaned digest groupings (windows long past, e.g. for deleted users).
    for (const key of await store.listDueDigestKeys(now - NOTIFICATION_RETENTION_MS, 100)) {
      await store.deleteNotificationDigestItems(key);
    }
  } catch {
    /* notification pruning must never fail the run GC */
  }
  const plan = planGc(await store.gcInventory(), policy, now, wsRetention);
  for (const id of plan.runIds) {
    try {
      await artifacts.delete(id); // artifact bytes (object store or fs)
      await logs.delete(id); // log bytes (object store or fs)
      rmSync(join(logsRoot, id), { recursive: true, force: true }); // local scratch / run.json
    } catch {
      /* dir/objects may already be gone; still prune the rows */
    }
    await store.pruneRun(id);
  }
  return { prunedRuns: plan.runIds.length, freedBytes: plan.freedBytes, runIds: plan.runIds };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function toInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Build a retention policy from environment variables (all optional):
 * FW_RETENTION_RUNS (per project), FW_RETENTION_DAYS, FW_ARTIFACT_QUOTA_BYTES. */
export function parseRetentionPolicy(env: NodeJS.ProcessEnv): RetentionPolicy {
  const keepPerProject = toInt(env.FW_RETENTION_RUNS);
  const days = toInt(env.FW_RETENTION_DAYS);
  const quota = toInt(env.FW_ARTIFACT_QUOTA_BYTES);
  return {
    ...(keepPerProject !== undefined && keepPerProject > 0 ? { keepPerProject } : {}),
    ...(days !== undefined && days > 0 ? { maxAgeMs: days * DAY_MS } : {}),
    ...(quota !== undefined && quota > 0 ? { maxArtifactBytes: quota } : {}),
  };
}
