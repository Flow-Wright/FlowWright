/**
 * JUnit XML reporter: one `<testcase>` per stage (failed → `<failure>`, skipped →
 * `<skipped>`). Universal — drives per-stage detail in any CI that ingests JUnit.
 */
import type { ExecEvent, StageStatus } from "@flowwright/core";

type CaseStatus = StageStatus | "skipped";

interface Case {
  id: string;
  status: CaseStatus;
  ms: number;
  /** Failing command and exit code, so the report says more than "it failed". */
  command?: string;
  exitCode?: number | null;
  /** Why a stage was skipped: `when`, `upstream-failed` or `cancelled`. */
  reason?: string;
}

export function createJunitReporter(write: (xml: string) => void): (event: ExecEvent) => void {
  let name = "pipeline";
  const cases: Case[] = [];
  // Per stage: with concurrency, one shared "last command" would be attributed to
  // whichever stage happened to finish next.
  const displays = new Map<string, string>();
  const exits = new Map<string, number | null>();

  return (e) => {
    if (e.type === "run.started") name = e.plan.name;
    else if (e.type === "step.started") displays.set(e.stageId, e.display);
    else if (e.type === "step.finished") {
      if (e.status === "failed") exits.set(e.stageId, e.exitCode);
    } else if (e.type === "stage.finished") {
      const failed = e.status === "failed" || e.status === "cancelled";
      cases.push({
        id: e.stageId,
        status: e.status,
        ms: e.durationMs,
        ...(failed && displays.has(e.stageId) ? { command: displays.get(e.stageId)! } : {}),
        ...(failed && exits.has(e.stageId) ? { exitCode: exits.get(e.stageId)! } : {}),
      });
      displays.delete(e.stageId);
      exits.delete(e.stageId);
    } else if (e.type === "stage.skipped") cases.push({ id: e.stageId, status: "skipped", ms: 0, reason: e.reason });
    else if (e.type === "run.finished") write(renderJunit(name, cases, e.durationMs));
  };
}

function renderJunit(name: string, cases: readonly Case[], runMs: number): string {
  const failures = cases.filter((c) => c.status === "failed" || c.status === "cancelled").length;
  const skipped = cases.filter((c) => c.status === "skipped").length;
  // Wall clock, not the sum of stage durations — under `-j` those overlap, and summing
  // them reports several times the real elapsed time.
  const time = (runMs / 1000).toFixed(3);

  const body = cases
    .map((c) => {
      const t = (c.ms / 1000).toFixed(3);
      let inner = "";
      if (c.status === "failed" || c.status === "cancelled") {
        const detail = [c.command !== undefined ? `command: ${c.command}` : "", c.exitCode != null ? `exit code: ${c.exitCode}` : ""]
          .filter(Boolean)
          .join("\n");
        inner =
          detail === ""
            ? `\n      <failure message="stage ${esc(c.status)}"/>\n    `
            : `\n      <failure message="stage ${esc(c.status)}">${esc(detail)}</failure>\n    `;
      } else if (c.status === "skipped") {
        inner = c.reason !== undefined ? `\n      <skipped message="${esc(c.reason)}"/>\n    ` : `\n      <skipped/>\n    `;
      }
      return `    <testcase name="${esc(c.id)}" classname="${esc(name)}" time="${t}">${inner}</testcase>`;
    })
    .join("\n");

  const attrs = `tests="${cases.length}" failures="${failures}" skipped="${skipped}" time="${time}"`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<testsuites name="${esc(name)}" ${attrs}>\n` +
    `  <testsuite name="${esc(name)}" ${attrs}>\n${body}\n  </testsuite>\n` +
    `</testsuites>\n`
  );
}

function esc(s: string): string {
  return (
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      // Command strings reach the failure body now, and XML 1.0 rejects these outright.
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
  );
}
