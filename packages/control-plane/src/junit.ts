/**
 * Minimal, dependency-free JUnit XML parser. Pipelines emit test reports
 * as artifacts (e.g. `junit.xml`); this extracts the suites/cases the UI shows,
 * linked to the stage that produced the artifact. It targets the common JUnit
 * subset every CI test runner writes (Surefire/jest-junit/pytest/etc.) — double-
 * quoted attributes, `<testsuite>`/`<testcase>` with optional `<failure>`,
 * `<error>`, `<skipped>` children — and tolerates extra elements it doesn't know.
 */
import type { TestCaseDto, TestStatus } from "@flowwright/api-contract";

export interface ParsedSuite {
  name: string;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  timeMs: number;
  cases: TestCaseDto[];
}

/** Cheap check before reading a file: does this look like a JUnit report? */
export function looksLikeJunit(content: string): boolean {
  return /<testsuite\b/.test(content) || /<testcases?\b/.test(content);
}

function decode(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#10;/g, "\n")
    .replace(/&#9;/g, "\t")
    .replace(/&#13;/g, "\r")
    .replace(/&amp;/g, "&");
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) out[m[1]!] = decode(m[2]!);
  return out;
}

function seconds(value: string | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1000) : 0;
}

/** Parse a single `<testcase>` element (its attrs tag + inner XML). */
function parseCase(attrTag: string, inner: string): TestCaseDto {
  const a = attrs(attrTag);
  let status: TestStatus = "passed";
  let message: string | null = null;
  const failure = /<(failure|error|skipped)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(inner);
  if (failure) {
    status = failure[1] === "failure" ? "failed" : failure[1] === "error" ? "error" : "skipped";
    const fa = attrs(failure[2] ?? "");
    const body = (failure[3] ?? "").trim();
    message = fa.message ?? (body !== "" ? decode(body) : null);
  }
  return {
    name: a.name ?? "(unnamed)",
    classname: a.classname ?? null,
    status,
    timeMs: seconds(a.time),
    message,
  };
}

/** Parse JUnit XML into suites. Returns `[]` for non-JUnit or unparseable input. */
export function parseJunitXml(xml: string): ParsedSuite[] {
  const suites: ParsedSuite[] = [];
  // Each <testsuite>…</testsuite> (self-closing suites carry no cases, skip them).
  for (const sm of xml.matchAll(/<testsuite\b([^>]*)>([\s\S]*?)<\/testsuite>/g)) {
    const sa = attrs(sm[1] ?? "");
    const body = sm[2] ?? "";
    const cases: TestCaseDto[] = [];
    for (const cm of body.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      cases.push(parseCase(cm[1] ?? "", cm[2] ?? ""));
    }
    const count = (s: TestStatus): number => cases.filter((c) => c.status === s).length;
    suites.push({
      name: sa.name ?? "suite",
      tests: cases.length,
      failures: count("failed"),
      errors: count("error"),
      skipped: count("skipped"),
      timeMs: cases.reduce((sum, c) => sum + c.timeMs, 0) || seconds(sa.time),
      cases,
    });
  }
  return suites;
}
