import { describe, it, expect } from "vitest";
import { createRenderer, createGroupedRenderer } from "../src/render.js";
import type { ExecEvent, ExecutionPlan } from "@flowwright/core";

const plan: ExecutionPlan = { version: 2, name: "demo", stages: [] };

function collect(events: ExecEvent[]): { out: string; err: string } {
  let out = "";
  let err = "";
  const render = createRenderer({
    out: (s) => {
      out += s;
    },
    err: (s) => {
      err += s;
    },
    color: false,
  });
  for (const e of events) render(e);
  return { out, err };
}

describe("createRenderer", () => {
  it("renders a successful run with streamed output", () => {
    const { out } = collect([
      { type: "run.started", plan, at: 0 },
      { type: "stage.started", stageId: "build", name: "Build", at: 1 },
      { type: "step.started", stageId: "build", stepId: "build:0", display: "pnpm build", at: 2 },
      { type: "step.output", stageId: "build", stepId: "build:0", stream: "stdout", chunk: "compiling\n" },
      { type: "step.finished", stageId: "build", stepId: "build:0", status: "success", exitCode: 0, durationMs: 1200, at: 3 },
      { type: "stage.finished", stageId: "build", status: "success", durationMs: 1200, attempts: 1, at: 4 },
      { type: "run.finished", status: "success", exitCode: 0, durationMs: 1300, at: 5 },
    ]);
    expect(out).toContain("FlowWright");
    expect(out).toContain("$ pnpm build");
    expect(out).toContain("compiling");
    expect(out).toContain("✓ build");
    expect(out).toContain("Run succeeded");
  });

  it("routes stderr output and prints a failure footer", () => {
    const { out, err } = collect([
      { type: "run.started", plan, at: 0 },
      { type: "stage.started", stageId: "test", name: "Test", at: 1 },
      { type: "step.started", stageId: "test", stepId: "test:0", display: "pnpm test", at: 2 },
      { type: "step.output", stageId: "test", stepId: "test:0", stream: "stderr", chunk: "1 failing\n" },
      { type: "step.finished", stageId: "test", stepId: "test:0", status: "failed", exitCode: 1, durationMs: 50, at: 3 },
      { type: "stage.finished", stageId: "test", status: "failed", durationMs: 50, attempts: 1, at: 4 },
      { type: "run.finished", status: "failed", exitCode: 1, durationMs: 60, at: 5 },
    ]);
    expect(err).toContain("1 failing");
    expect(out).toContain("✗ test");
    expect(out).toContain("Run failed");
    expect(out).toContain("failed stage: test");
    expect(out).toContain("command:      pnpm test");
    expect(out).toContain("exit code:    1");
  });
});

describe("createGroupedRenderer (parallel)", () => {
  it("buffers each stage's output and flushes it in completion order", () => {
    let out = "";
    const render = createGroupedRenderer({ out: (s) => (out += s), err: () => {}, color: false });
    const events: ExecEvent[] = [
      { type: "run.started", plan, at: 0 },
      { type: "stage.started", stageId: "a", name: "A", at: 1 },
      { type: "stage.started", stageId: "b", name: "B", at: 2 },
      { type: "step.output", stageId: "a", stepId: "a:0", stream: "stdout", chunk: "a-out\n" },
      { type: "step.output", stageId: "b", stepId: "b:0", stream: "stdout", chunk: "b-out\n" },
      { type: "stage.finished", stageId: "b", status: "success", durationMs: 5, attempts: 1, at: 3 },
      { type: "stage.finished", stageId: "a", status: "success", durationMs: 9, attempts: 1, at: 4 },
      { type: "run.finished", status: "success", exitCode: 0, durationMs: 10, at: 5 },
    ];
    for (const e of events) render(e);

    // B finished first, so its block (with b-out) prints before A's — not interleaved.
    expect(out.indexOf("✓ B")).toBeLessThan(out.indexOf("✓ A"));
    expect(out.indexOf("b-out")).toBeLessThan(out.indexOf("a-out"));
    expect(out.indexOf("✓ B")).toBeLessThan(out.indexOf("b-out"));
    expect(out).toContain("Run succeeded");
  });
});
