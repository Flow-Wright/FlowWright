/**
 * GitHub Actions reporter: wraps each stage's logs in a `::group::`, emits
 * `::error::` annotations on failure, and writes a markdown job summary. Turns a
 * single `flow run` step into a per-stage, collapsible, annotated check.
 */
import type { ExecEvent } from "@flowwright/core";
import { formatDuration } from "../format.js";

export interface GithubReporterIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Receives the markdown job summary at run end (default: $GITHUB_STEP_SUMMARY). */
  writeSummary?: (markdown: string) => void;
}

const ICON: Record<string, string> = { success: "✅", failed: "❌", skipped: "⏭️", cancelled: "⏹️" };

export function createGithubReporter(io: GithubReporterIo): (event: ExecEvent) => void {
  let name = "pipeline";
  let lastDisplay = "";
  let failExit: number | null = null;
  const rows: Array<{ id: string; status: string; ms: number }> = [];

  return (e) => {
    switch (e.type) {
      case "run.started":
        name = e.plan.name;
        io.out(`FlowWright · ${name}\n`);
        return;
      case "stage.started":
        io.out(`::group::${e.name}\n`);
        return;
      case "step.started":
        lastDisplay = e.display;
        io.out(`$ ${e.display}\n`);
        return;
      case "step.output":
        (e.stream === "stderr" ? io.err : io.out)(e.chunk);
        return;
      case "cache.restored":
        io.out(`cache ${e.hit ? "hit" : "miss"}: ${e.path}\n`);
        return;
      case "cache.saved":
        io.out(`cache saved: ${e.path}\n`);
        return;
      case "step.finished":
        if (e.status === "failed") failExit = e.exitCode;
        return;
      case "stage.finished":
        io.out("::endgroup::\n");
        rows.push({ id: e.stageId, status: e.status, ms: e.durationMs });
        if (e.status === "failed") {
          io.out(`::error title=Stage ${e.stageId} failed::${oneLine(lastDisplay)} (exit ${failExit ?? "?"})\n`);
        }
        return;
      case "stage.skipped":
        rows.push({ id: e.stageId, status: "skipped", ms: 0 });
        return;
      case "run.finished":
        io.out(`${e.status} in ${formatDuration(e.durationMs)}\n`);
        if (e.status === "failed") io.out("::error::FlowWright run failed\n");
        io.writeSummary?.(renderSummary(name, rows, e.durationMs));
        return;
    }
  };
}

/** GHA annotation messages must be single-line (encode newlines). */
function oneLine(s: string): string {
  return s.replace(/\r?\n/g, "%0A");
}

function renderSummary(name: string, rows: ReadonlyArray<{ id: string; status: string; ms: number }>, totalMs: number): string {
  let md = `## FlowWright — ${name}\n\n| Stage | Status | Time |\n| --- | --- | --- |\n`;
  for (const r of rows) md += `| ${r.id} | ${ICON[r.status] ?? ""} ${r.status} | ${formatDuration(r.ms)} |\n`;
  md += `\n_Total: ${formatDuration(totalMs)}_\n`;
  return md;
}
