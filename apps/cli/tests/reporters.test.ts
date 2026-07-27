import { describe, it, expect } from "vitest";
import type { ExecEvent, ExecutionPlan } from "@flowwright/core";
import { createGithubReporter } from "../src/reporters/github.js";
import { createGitlabReporter } from "../src/reporters/gitlab.js";
import { createJunitReporter } from "../src/reporters/junit.js";
import { detectProvider } from "../src/env.js";
import { selectKind } from "../src/reporters/index.js";
import type { Io } from "../src/io.js";

const plan: ExecutionPlan = { version: 2, name: "demo", stages: [] };

function feed(reporter: (e: ExecEvent) => void, events: ExecEvent[]): void {
  for (const e of events) reporter(e);
}

const successRun: ExecEvent[] = [
  { type: "run.started", plan, at: 0 },
  { type: "stage.started", stageId: "build", name: "Build", at: 1 },
  { type: "step.started", stageId: "build", stepId: "build:0", display: "pnpm build", at: 2 },
  { type: "step.output", stageId: "build", stepId: "build:0", stream: "stdout", chunk: "ok\n", at: 2 },
  { type: "step.finished", stageId: "build", stepId: "build:0", status: "success", exitCode: 0, durationMs: 10, at: 3 },
  { type: "stage.finished", stageId: "build", status: "success", durationMs: 10, attempts: 1, at: 4 },
  { type: "run.finished", status: "success", exitCode: 0, durationMs: 12, at: 5 },
];

const failRun: ExecEvent[] = [
  { type: "run.started", plan, at: 0 },
  { type: "stage.started", stageId: "test", name: "Test", at: 1 },
  { type: "step.started", stageId: "test", stepId: "test:0", display: "pnpm test", at: 2 },
  { type: "step.finished", stageId: "test", stepId: "test:0", status: "failed", exitCode: 2, durationMs: 5, at: 3 },
  { type: "stage.finished", stageId: "test", status: "failed", durationMs: 5, attempts: 1, at: 4 },
  { type: "stage.skipped", stageId: "deploy", reason: "upstream-failed", at: 5 },
  { type: "run.finished", status: "failed", exitCode: 2, durationMs: 6, at: 6 },
];

describe("github reporter", () => {
  it("groups stages and writes a summary", () => {
    let out = "";
    let summary = "";
    feed(createGithubReporter({ out: (s) => (out += s), err: () => {}, writeSummary: (m) => (summary = m) }), successRun);
    expect(out).toContain("::group::Build");
    expect(out).toContain("::endgroup::");
    expect(summary).toContain("| build | ✅ success |");
  });

  it("emits an error annotation on failure", () => {
    let out = "";
    feed(createGithubReporter({ out: (s) => (out += s), err: () => {} }), failRun);
    expect(out).toContain("::error title=Stage test failed::pnpm test (exit 2)");
    expect(out).toContain("::error::FlowWright run failed");
  });
});

describe("gitlab reporter", () => {
  it("wraps stages in section markers", () => {
    let out = "";
    feed(createGitlabReporter({ out: (s) => (out += s), err: () => {}, now: () => 1_000_000 }), successRun);
    expect(out).toContain("section_start:1000:build");
    expect(out).toContain("section_end:1000:build");
  });
});

describe("junit reporter", () => {
  it("renders a testcase per stage with failures and skips", () => {
    let xml = "";
    feed(createJunitReporter((x) => (xml = x)), failRun);
    expect(xml).toContain('tests="2" failures="1" skipped="1"');
    expect(xml).toContain('<testcase name="test"');
    expect(xml).toContain("<failure");
    expect(xml).toContain('<skipped message="upstream-failed"/>');
  });
});

describe("provider detection + selection", () => {
  it("detects providers from env", () => {
    expect(detectProvider({ GITHUB_ACTIONS: "true" })).toBe("github");
    expect(detectProvider({ GITLAB_CI: "true" })).toBe("gitlab");
    expect(detectProvider({ CI: "true" })).toBe("ci");
    expect(detectProvider({})).toBe("local");
  });

  it("selectKind honors flags, then --json, then the provider", () => {
    const base: Io = { out: () => {}, err: () => {}, cwd: ".", color: false, json: false, env: {} };
    expect(selectKind({ ...base, env: { GITHUB_ACTIONS: "true" } }, {})).toBe("github");
    expect(selectKind({ ...base, json: true }, {})).toBe("json");
    expect(selectKind(base, { reporter: "gitlab" })).toBe("gitlab");
    expect(selectKind(base, {})).toBe("pretty");
  });
});

// Two stages overlapping, as they do under `-j > 1`.
const parallelRun: ExecEvent[] = [
  { type: "run.started", plan, at: 0 },
  { type: "stage.started", stageId: "lint", name: "Lint", at: 1 },
  { type: "stage.started", stageId: "test", name: "Test", at: 1 },
  { type: "step.started", stageId: "lint", stepId: "lint:0", display: "pnpm lint", at: 2 },
  { type: "step.started", stageId: "test", stepId: "test:0", display: "pnpm test", at: 2 },
  { type: "step.finished", stageId: "test", stepId: "test:0", status: "failed", exitCode: 3, durationMs: 5, at: 3 },
  { type: "stage.finished", stageId: "lint", status: "success", durationMs: 9, attempts: 1, at: 4 },
  { type: "stage.finished", stageId: "test", status: "failed", durationMs: 5, attempts: 1, at: 4 },
  { type: "run.finished", status: "failed", exitCode: 3, durationMs: 10, at: 5 },
];

const cancelledRun: ExecEvent[] = [
  { type: "run.started", plan, at: 0 },
  { type: "stage.started", stageId: "build", name: "Build", at: 1 },
  { type: "stage.finished", stageId: "build", status: "cancelled", durationMs: 7, attempts: 1, at: 2 },
  { type: "run.finished", status: "cancelled", exitCode: 130, durationMs: 8, at: 3 },
];

describe("github reporter — concurrency", () => {
  it("never nests groups when grouped, and attributes each failure to its own stage", () => {
    let out = "";
    feed(createGithubReporter({ out: (s) => (out += s), err: () => {}, grouped: true }), parallelRun);

    // GHA does not nest groups: every ::group:: must be closed before the next opens.
    let depth = 0;
    for (const line of out.split("\n")) {
      if (line.startsWith("::group::")) depth++;
      if (line.startsWith("::endgroup::")) depth--;
      expect(depth).toBeLessThanOrEqual(1);
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    // The annotation names the failing stage's own command, not the other stage's.
    expect(out).toContain("::error title=Stage test failed::pnpm test (exit 3)");
    expect(out).not.toContain("::error title=Stage test failed::pnpm lint");
  });

  it("streams live when not grouped", () => {
    let out = "";
    feed(createGithubReporter({ out: (s) => (out += s), err: () => {} }), successRun);
    // The group opens before the step output, rather than after the stage ends.
    expect(out.indexOf("::group::Build")).toBeLessThan(out.indexOf("$ pnpm build"));
  });
});

describe("github reporter — skips and escaping", () => {
  it("logs skipped stages and carries the reason into the summary", () => {
    let out = "";
    let summary = "";
    feed(createGithubReporter({ out: (s) => (out += s), err: () => {}, writeSummary: (m) => (summary = m) }), failRun);
    expect(out).toContain("::notice title=Stage deploy skipped::upstream-failed");
    expect(summary).toContain("skipped (upstream-failed)");
  });

  it("escapes % before the newline escapes", () => {
    let out = "";
    const r = createGithubReporter({ out: (s) => (out += s), err: () => {} });
    feed(r, [
      { type: "run.started", plan, at: 0 },
      { type: "stage.started", stageId: "b", name: "B", at: 1 },
      { type: "step.started", stageId: "b", stepId: "b:0", display: "printf '%s'", at: 2 },
      { type: "step.finished", stageId: "b", stepId: "b:0", status: "failed", exitCode: 1, durationMs: 1, at: 3 },
      { type: "stage.finished", stageId: "b", status: "failed", durationMs: 1, attempts: 1, at: 4 },
    ]);
    expect(out).toContain("printf '%25s'");
  });
});

describe("gitlab reporter", () => {
  it("collapses sections and reports duration and exit code", () => {
    let out = "";
    feed(createGitlabReporter({ out: (s) => (out += s), err: () => {}, now: () => 1_000_000 }), failRun);
    expect(out).toContain("section_start:1000:test[collapsed=true]");
    expect(out).toContain("(exit 2)");
    expect(out).toContain("failed in");
  });

  it("reports cache saves, which it used to drop", () => {
    let out = "";
    const r = createGitlabReporter({ out: (s) => (out += s), err: () => {}, now: () => 0 });
    feed(r, [
      { type: "run.started", plan, at: 0 },
      { type: "stage.started", stageId: "i", name: "I", at: 1 },
      { type: "cache.saved", stageId: "i", path: "node_modules", key: "k", at: 2 },
      { type: "stage.finished", stageId: "i", status: "success", durationMs: 1, attempts: 1, at: 3 },
    ]);
    expect(out).toContain("cache saved: node_modules");
  });
});

describe("junit reporter", () => {
  it("uses wall clock for the suite, not the sum of stages", () => {
    let xml = "";
    feed(createJunitReporter((s) => (xml = s)), parallelRun);
    // Stages sum to 14ms but the run took 10ms — the suite must report the run.
    expect(xml).toContain('<testsuites name="demo" tests="2" failures="1" skipped="0" time="0.010">');
  });

  it("puts the failing command and exit code in the failure body", () => {
    let xml = "";
    feed(createJunitReporter((s) => (xml = s)), failRun);
    expect(xml).toContain("command: pnpm test");
    expect(xml).toContain("exit code: 2");
    expect(xml).toContain('<skipped message="upstream-failed"/>');
  });

  it("records a cancelled run", () => {
    let xml = "";
    feed(createJunitReporter((s) => (xml = s)), cancelledRun);
    expect(xml).toContain('message="stage cancelled"');
  });
});
