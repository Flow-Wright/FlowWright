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
  { type: "step.output", stageId: "build", stepId: "build:0", stream: "stdout", chunk: "ok\n" },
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
    expect(xml).toContain("<skipped/>");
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
