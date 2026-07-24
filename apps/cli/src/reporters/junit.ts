/**
 * JUnit XML reporter: one `<testcase>` per stage (failed → `<failure>`, skipped →
 * `<skipped>`). Universal — drives per-stage detail in any CI that ingests JUnit.
 */
import type { ExecEvent, StageStatus } from "@flowwright/core";

type CaseStatus = StageStatus | "skipped";

export function createJunitReporter(write: (xml: string) => void): (event: ExecEvent) => void {
  let name = "pipeline";
  const cases: Array<{ id: string; status: CaseStatus; ms: number }> = [];

  return (e) => {
    if (e.type === "run.started") name = e.plan.name;
    else if (e.type === "stage.finished") cases.push({ id: e.stageId, status: e.status, ms: e.durationMs });
    else if (e.type === "stage.skipped") cases.push({ id: e.stageId, status: "skipped", ms: 0 });
    else if (e.type === "run.finished") write(renderJunit(name, cases));
  };
}

function renderJunit(name: string, cases: ReadonlyArray<{ id: string; status: CaseStatus; ms: number }>): string {
  const failures = cases.filter((c) => c.status === "failed" || c.status === "cancelled").length;
  const skipped = cases.filter((c) => c.status === "skipped").length;
  const time = (cases.reduce((a, c) => a + c.ms, 0) / 1000).toFixed(3);

  const body = cases
    .map((c) => {
      const t = (c.ms / 1000).toFixed(3);
      const inner =
        c.status === "failed" || c.status === "cancelled"
          ? `\n      <failure message="stage ${esc(c.status)}"/>\n    `
          : c.status === "skipped"
            ? `\n      <skipped/>\n    `
            : "";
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
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
