/**
 * Provider run-status reporting. Reports each provider-triggered
 * run's status back onto the triggering commit as a GitHub commit status.
 *
 * A periodic reconciler mirrors delivery reconciliation:
 * it reads the authoritative `runs.status` from the store — independent of which
 * process executed the run — and converges the provider status. This is
 * idempotent (a per-run `sc_status_state` records the last-reported state) and
 * survives restarts + transient failures (a failed report leaves the state
 * unchanged, so the next tick retries). Reporting degrades to a no-op when no
 * provider is configured or the provider lacks the `commitStatus` capability.
 */
import type { RunRow } from "@flowwright/runtime";
import type { ServiceContext } from "../services/index.js";
import { testResults } from "../services/index.js";
import { resolveInstallationAuth } from "./installation-auth.js";
import type { CheckAnnotation, CheckOutput, NormalizedRunStatus } from "./provider-adapter.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();
/** How far back the reconciler considers runs (bounds the working set). */
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_BATCH = 100;
const STATUS_CONTEXT = "flowwright";

/** Map a FlowWright run status to the coarse provider-neutral status we report.
 * queued+running collapse to a single `running` (→ provider `pending`) so we don't
 * re-post on the queued→running transition. */
export function runStatusToReported(status: string): NormalizedRunStatus {
  switch (status) {
    case "success":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    default:
      // queued, running, cancelling, and anything non-terminal.
      return "running";
  }
}

const DESCRIPTION: Record<string, string> = {
  running: "Run in progress",
  succeeded: "Run succeeded",
  failed: "Run failed",
  cancelled: "Run cancelled",
  skipped: "Run skipped",
};

/**
 * Report one run's status to its provider if it changed. Idempotent + best-effort:
 * on success persists the reported state; on failure logs and leaves the state so
 * the reconciler retries. Returns whether a status was pushed (for tests).
 *
 * Providers advertising `richChecks` (GitHub) get a **check run** (title + summary +
 * failing-test list) instead of a plain commit status; others get the commit status.
 */
export async function reportRunStatus(ctx: ServiceContext, run: RunRow): Promise<boolean> {
  if (run.source === null || run.projectId === null) return false;
  const registry = ctx.providerRegistry ?? null;
  if (registry === null || !registry.has(run.source.configId)) return false;
  const adapter = registry.get(run.source.configId);
  const useChecks = adapter.capabilities().richChecks && adapter.createCheckRun !== undefined && adapter.updateCheckRun !== undefined;
  if (!useChecks && !adapter.capabilities().commitStatus) return false;

  const desired = runStatusToReported(run.status);
  if (run.statusReported === desired) return false; // nothing changed
  if (run.gitSha === null) return false; // no commit to report to

  const link = await ctx.store.getProjectRepositoryLink(run.projectId);
  if (link === null) return false;
  const installation = await ctx.store.getProviderInstallation(link.installationId);
  if (installation === null) return false;
  const repo = await ctx.store.getProviderRepository(link.installationId, link.providerRepositoryId);

  let detailsUrl: string | undefined;
  if (ctx.externalBaseUrl !== undefined && run.workspaceId !== null) {
    const workspace = await ctx.store.getWorkspace(run.workspaceId);
    if (workspace !== null) detailsUrl = `${ctx.externalBaseUrl}/w/${encodeURIComponent(workspace.slug)}/runs/${encodeURIComponent(run.id)}`;
  }

  try {
    const auth = await resolveInstallationAuth(ctx, installation);
    if (useChecks) {
      const output = await buildCheckOutput(ctx, run, desired);
      if (run.checkRunId === null) {
        const ref = await adapter.createCheckRun!({
          installationId: installation.providerInstallationId,
          repositoryId: run.source.repositoryId,
          ...(repo?.fullName !== undefined ? { repositoryFullName: repo.fullName } : {}),
          sha: run.gitSha,
          status: desired,
          name: run.pipeline || STATUS_CONTEXT,
          ...(detailsUrl !== undefined ? { detailsUrl } : {}),
          output,
          auth,
        });
        await ctx.store.setRunCheckReported(run.id, ref.checkRunId, desired);
      } else {
        await adapter.updateCheckRun!(
          { provider: adapter.name, installationId: installation.providerInstallationId, repositoryId: run.source.repositoryId, sha: run.gitSha, checkRunId: run.checkRunId },
          { status: desired, ...(detailsUrl !== undefined ? { detailsUrl } : {}), output },
        );
        await ctx.store.setRunCheckReported(run.id, run.checkRunId, desired);
      }
      return true;
    }
    await adapter.createRunStatus({
      installationId: installation.providerInstallationId,
      repositoryId: run.source.repositoryId,
      ...(repo?.fullName !== undefined ? { repositoryFullName: repo.fullName } : {}),
      sha: run.gitSha,
      status: desired,
      description: DESCRIPTION[desired] ?? desired,
      ...(detailsUrl !== undefined ? { detailsUrl } : {}),
      context: STATUS_CONTEXT,
      auth,
    });
    await ctx.store.setRunStatusReported(run.id, desired);
    return true;
  } catch (e) {
    // Leave sc_status_state unchanged so the reconciler retries next tick; the run
    // result is never affected by a reporting failure.
    process.stderr.write(`scm status report failed for run ${run.id}: ${e instanceof Error ? e.message : String(e)}\n`);
    return false;
  }
}

/** Matches a `path.ext:line` location hint in a test failure message (best-effort). */
const LOCATION_RE = /([\w./\\-]+\.[A-Za-z]\w*):(\d+)/;
/** Cap failing-test detail so a huge suite can't blow the check payload. */
const MAX_FAILING_ROWS = 20;

/**
 * Build a check run's output from the run's JUnit test results (best-effort). A
 * running run gets a minimal summary; a terminal run gets counts + a failing-test
 * table, plus file/line annotations only where a message clearly yields a location.
 */
async function buildCheckOutput(ctx: ServiceContext, run: RunRow, desired: NormalizedRunStatus): Promise<CheckOutput> {
  if (desired === "running") return { title: "In progress", summary: "FlowWright run is in progress." };

  let results: Awaited<ReturnType<typeof testResults>> | undefined;
  try {
    results = await testResults(ctx, run.id);
  } catch {
    results = undefined; // artifacts unavailable (e.g. remote store) → counts-free summary
  }
  if (results === undefined || results.suites.length === 0) {
    return { title: DESCRIPTION[desired] ?? desired, summary: `FlowWright run ${desired}.` };
  }

  const t = results.totals;
  const failing = results.suites.flatMap((s) => s.cases.filter((c) => c.status === "failed" || c.status === "error").map((c) => ({ suite: s.name, name: c.name, message: c.message, classname: c.classname })));
  const passed = Math.max(0, t.tests - t.failures - t.errors - t.skipped);
  const title = t.failures + t.errors > 0 ? `${t.failures + t.errors} failed, ${passed} passed` : `${passed} passed`;
  const summary = `**${t.tests}** tests — ${t.failures} failed, ${t.errors} errored, ${t.skipped} skipped.`;

  let text: string | undefined;
  if (failing.length > 0) {
    const rows = failing.slice(0, MAX_FAILING_ROWS).map((f) => `| ${cell(f.suite)} | ${cell(f.name)} | ${cell((f.message ?? "").replace(/\s+/g, " "))} |`);
    text = ["| Suite | Test | Message |", "|---|---|---|", ...rows].join("\n") + (failing.length > MAX_FAILING_ROWS ? `\n\n…and ${failing.length - MAX_FAILING_ROWS} more.` : "");
  }
  const annotations = buildAnnotations(failing);
  return { title, summary, ...(text !== undefined ? { text } : {}), ...(annotations.length > 0 ? { annotations } : {}) };
}

/** Escape a markdown table cell and clamp its length. */
function cell(s: string): string {
  return s.replace(/\|/g, "\\|").slice(0, 160);
}

/** Best-effort file/line annotations from failing cases — only when a location parses. */
function buildAnnotations(failing: Array<{ suite: string; name: string; message: string | null; classname: string | null }>): CheckAnnotation[] {
  const out: CheckAnnotation[] = [];
  for (const f of failing) {
    const m = LOCATION_RE.exec(f.message ?? "") ?? LOCATION_RE.exec(f.classname ?? "");
    if (m === null) continue;
    const line = Number(m[2]);
    if (!Number.isFinite(line) || line < 1) continue;
    out.push({ path: m[1]!, startLine: line, endLine: line, level: "failure", message: (f.message ?? f.name).slice(0, 1000), title: f.name.slice(0, 255) });
    if (out.length >= 50) break;
  }
  return out;
}

export interface StatusReporterOptions {
  ctx: ServiceContext;
  intervalMs?: number;
  windowMs?: number;
  batch?: number;
}

export interface StatusReporter {
  tick(now: number): Promise<void>;
  start(): void;
  stop(): void;
}

/** A periodic reconciler that converges provider status for recent
 * provider-triggered runs. `tick(now)` is injectable for tests. */
export function createStatusReporter(opts: StatusReporterOptions): StatusReporter {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const batch = opts.batch ?? DEFAULT_BATCH;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function tick(at: number): Promise<void> {
    if (opts.ctx.providerRegistry === undefined) return;
    // One replica reports at a time; sc_status_state keeps it idempotent regardless.
    await opts.ctx.store.withAdvisoryLock("scm:reconcile:status", async () => {
      const runs = await opts.ctx.store.listRunsNeedingStatusReport({ since: at - windowMs, limit: batch });
      for (const run of runs) await reportRunStatus(opts.ctx, run);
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
