import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { TestResultsDtoSchema } from "@flowwright/api-contract";
import { looksLikeJunit, parseJunitXml } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

const SAMPLE = `<?xml version="1.0"?>
<testsuites>
  <testsuite name="unit" tests="4" failures="1" errors="0" skipped="1" time="1.5">
    <testcase name="adds" classname="math" time="0.10"/>
    <testcase name="subtracts" classname="math" time="0.20">
      <failure message="expected 1 to be 2" type="AssertionError">at math.test.ts:7</failure>
    </testcase>
    <testcase name="divides" classname="math" time="0">
      <error message="boom"/>
    </testcase>
    <testcase name="legacy" classname="math" time="0.05"><skipped/></testcase>
  </testsuite>
</testsuites>`;

describe("parseJunitXml", () => {
  it("parses suites and cases with status, time and messages", () => {
    const suites = parseJunitXml(SAMPLE);
    expect(suites).toHaveLength(1);
    const s = suites[0]!;
    expect(s).toMatchObject({ name: "unit", tests: 4, failures: 1, errors: 1, skipped: 1 });
    const by = Object.fromEntries(s.cases.map((c) => [c.name, c]));
    expect(by.adds).toMatchObject({ status: "passed", classname: "math", timeMs: 100 });
    expect(by.subtracts).toMatchObject({ status: "failed", message: "expected 1 to be 2" });
    expect(by.divides).toMatchObject({ status: "error", message: "boom" });
    expect(by.legacy).toMatchObject({ status: "skipped" });
  });

  it("decodes entities and falls back to failure body text for messages", () => {
    const suites = parseJunitXml(`<testsuite name="s"><testcase name="t"><failure>a &lt; b &amp; c</failure></testcase></testsuite>`);
    expect(suites[0]!.cases[0]).toMatchObject({ status: "failed", message: "a < b & c" });
  });

  it("tolerates non-JUnit input", () => {
    expect(parseJunitXml("<root><not-a-suite/></root>")).toEqual([]);
    expect(looksLikeJunit("<html></html>")).toBe(false);
    expect(looksLikeJunit("<testsuite/>")).toBe(true);
  });
});

describe("GET /api/runs/:id/tests", () => {
  let dir: string;
  let store: RunStore;
  let srv: TestServer | undefined;
  let base: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-junit-"));
    store = await openRunStore(join(dir, "state.db"));
    store.startRun({ id: "r1", pipeline: "p", startedAt: 1 });
    store.finishRun("r1", { status: "failed", exitCode: 1, finishedAt: 2, durationMs: 1 });
    await mkdir(join(dir, "runs", "r1", "artifacts"), { recursive: true });
    await writeFile(join(dir, "runs", "r1", "artifacts", "report.xml"), SAMPLE);
    store.addArtifact({ runId: "r1", stageId: "test", name: "report.xml", sizeBytes: SAMPLE.length, sha256: "h", createdAt: 1 });
    // A non-JUnit xml artifact is ignored.
    await writeFile(join(dir, "runs", "r1", "artifacts", "other.xml"), "<config/>");
    store.addArtifact({ runId: "r1", stageId: "build", name: "other.xml", sizeBytes: 9, sha256: "h", createdAt: 1 });
    srv = await startTestServer({ store, logsRoot: join(dir, "runs") });
    base = srv.base;
  });
  afterEach(async () => {
    if (srv) await srv.close();
    srv = undefined;
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("aggregates JUnit artifacts into stage-linked test results", async () => {
    const body = (await (await fetch(`${base}/api/runs/r1/tests`)).json()) as {
      totals: Record<string, number>;
      suites: Array<Record<string, unknown>>;
    };
    expect(() => TestResultsDtoSchema.parse(body)).not.toThrow();
    expect(body.totals).toEqual({ tests: 4, failures: 1, errors: 1, skipped: 1, timeMs: 350 });
    expect(body.suites).toHaveLength(1);
    expect(body.suites[0]).toMatchObject({ name: "unit", stageId: "test", artifact: "report.xml" });
  });
});
