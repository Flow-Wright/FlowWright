/**
 * GitHub Actions reporter: wraps each stage's logs in a `::group::`, emits
 * `::error::` annotations on failure, and writes a markdown job summary. Turns a
 * single `flow run` step into a per-stage, collapsible, annotated check.
 *
 * GHA does not nest log groups, so under `-j > 1` the whole stage is buffered and
 * flushed as one group when it finishes. At `-j 1` output streams live, which matters
 * for watching a long stage.
 */
import type { ExecEvent } from "@flowwright/core";
import { formatDuration } from "../format.js";

export interface GithubReporterIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Receives the markdown job summary at run end (default: $GITHUB_STEP_SUMMARY). */
  writeSummary?: (markdown: string) => void;
  /** Buffer each stage and flush it as one group. Set when concurrency > 1. */
  grouped?: boolean;
}

const ICON: Record<string, string> = { success: "✅", failed: "❌", skipped: "⏭️", cancelled: "⏹️" };

interface Row {
  id: string;
  status: string;
  ms: number;
  reason?: string;
}

export function createGithubReporter(io: GithubReporterIo): (event: ExecEvent) => void {
  const grouped = io.grouped === true;
  let name = "pipeline";
  const rows: Row[] = [];
  // Per stage, not per run: with concurrent stages a single `lastDisplay`/`failExit`
  // would attribute one stage's command and exit code to another's annotation.
  const names = new Map<string, string>();
  const displays = new Map<string, string>();
  const exits = new Map<string, number | null>();
  const buffers = new Map<string, string[]>();

  /** Write now, or hold until the stage finishes. */
  const push = (stageId: string | undefined, s: string, stream: "out" | "err" = "out"): void => {
    if (grouped && stageId !== undefined) {
      const buf = buffers.get(stageId);
      if (buf) {
        buf.push(s);
        return;
      }
    }
    (stream === "err" ? io.err : io.out)(s);
  };

  return (e) => {
    switch (e.type) {
      case "run.started":
        name = e.plan.name;
        io.out(`FlowWright · ${name}\n`);
        return;
      case "stage.started":
        names.set(e.stageId, e.name);
        if (grouped) buffers.set(e.stageId, []);
        else io.out(`::group::${e.name}\n`);
        return;
      case "step.started":
        displays.set(e.stageId, e.display);
        push(e.stageId, `$ ${e.display}\n`);
        return;
      case "step.output":
        push(e.stageId, e.chunk, e.stream === "stderr" ? "err" : "out");
        return;
      case "cache.restored":
        push(e.stageId, `cache ${e.hit ? "hit" : "miss"}: ${e.path}\n`);
        return;
      case "cache.saved":
        push(e.stageId, `cache saved: ${e.path}\n`);
        return;
      case "stash.saved":
        push(e.stageId, `stash saved: ${e.name}\n`);
        return;
      case "stash.restored":
        push(e.stageId, `stash ${e.hit ? "restored" : "missing"}: ${e.name}\n`);
        return;
      case "step.finished":
        if (e.status === "failed") exits.set(e.stageId, e.exitCode);
        return;
      case "stage.finished": {
        if (grouped) {
          const buf = buffers.get(e.stageId) ?? [];
          buffers.delete(e.stageId);
          io.out(`::group::${names.get(e.stageId) ?? e.stageId}\n`);
          for (const chunk of buf) io.out(chunk);
        }
        io.out("::endgroup::\n");
        rows.push({ id: e.stageId, status: e.status, ms: e.durationMs });
        if (e.status === "failed") {
          const display = displays.get(e.stageId);
          // A stage can fail with no failing step (credential resolution), so both of
          // these are legitimately absent — say "?" rather than a neighbour's value.
          const exit = exits.get(e.stageId);
          io.out(
            `::error title=Stage ${e.stageId} failed::${oneLine(display ?? "stage failed")} (exit ${exit ?? "?"})\n`,
          );
        }
        names.delete(e.stageId);
        displays.delete(e.stageId);
        exits.delete(e.stageId);
        return;
      }
      case "stage.skipped":
        // Without this the stage is invisible in the log — its only trace was a
        // summary row, which is itself best-effort.
        io.out(`::notice title=Stage ${e.stageId} skipped::${e.reason}\n`);
        rows.push({ id: e.stageId, status: "skipped", ms: 0, reason: e.reason });
        return;
      case "run.finished":
        io.out(`${e.status} in ${formatDuration(e.durationMs)}\n`);
        if (e.status === "failed") io.out("::error::FlowWright run failed\n");
        io.writeSummary?.(renderSummary(name, rows, e.durationMs));
        return;
      default: {
        // Exhaustiveness: a new ExecEvent variant must be handled here, not dropped.
        const never: never = e;
        return never;
      }
    }
  };
}

/** GHA annotation data is percent-decoded, so `%` has to be escaped first. */
function oneLine(s: string): string {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function renderSummary(name: string, rows: readonly Row[], totalMs: number): string {
  let md = `## FlowWright — ${name}\n\n| Stage | Status | Time |\n| --- | --- | --- |\n`;
  for (const r of rows) {
    const status = r.reason !== undefined ? `${r.status} (${r.reason})` : r.status;
    md += `| ${r.id} | ${ICON[r.status] ?? ""} ${status} | ${formatDuration(r.ms)} |\n`;
  }
  md += `\n_Total: ${formatDuration(totalMs)}_\n`;
  return md;
}
