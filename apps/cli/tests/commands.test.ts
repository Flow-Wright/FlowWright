import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, validateCommand, explainCommand, listCommand, logsCommand, cleanCommand, doctorCommand } from "../src/commands.js";
import type { Io } from "../src/io.js";

const fixture = fileURLToPath(new URL("./fixtures/pipeline.ts", import.meta.url));
const cyclicFixture = fileURLToPath(new URL("./fixtures/cyclic.pipeline.ts", import.meta.url));

function mkIo(over: Partial<Io> = {}): { io: Io; out: () => string; err: () => string } {
  const outBuf: string[] = [];
  const errBuf: string[] = [];
  const io: Io = {
    out: (s) => outBuf.push(s),
    err: (s) => errBuf.push(s),
    cwd: process.cwd(),
    color: false,
    json: false,
    env: {},
    ...over,
  };
  return { io, out: () => outBuf.join(""), err: () => errBuf.join("") };
}

describe("cli commands (e2e against a fixture pipeline.ts)", () => {
  it("validate reports a valid pipeline", async () => {
    const { io, out } = mkIo();
    expect(await validateCommand(fixture, io)).toBe(0);
    expect(out()).toContain("is valid");
  });

  it("explain lists stages and their commands", async () => {
    const { io, out } = mkIo();
    expect(await explainCommand(fixture, io)).toBe(0);
    const text = out();
    expect(text).toContain("Pipeline: fixture");
    expect(text).toContain("greet");
    expect(text).toContain("-e");
  });

  it("explain refuses an invalid plan instead of printing an order that can never run", async () => {
    const { io, err } = mkIo();
    expect(await explainCommand(cyclicFixture, io)).toBe(1);
    expect(err()).toContain("[cycle]");
  });

  it("explain --json refuses an invalid plan rather than piping unchecked IR", async () => {
    const { io, out } = mkIo({ json: true });
    expect(await explainCommand(cyclicFixture, io)).toBe(1);
    expect(out()).toBe("");
  });

  it("run loads, executes, streams output, and exits 0", async () => {
    const { io, out } = mkIo();
    expect(await runCommand(fixture, io)).toBe(0);
    const text = out();
    expect(text).toContain("hi-from-fixture");
    expect(text).toContain("Run succeeded");
  });

  it("run --json emits NDJSON events", async () => {
    const { io, out } = mkIo({ json: true });
    expect(await runCommand(fixture, io)).toBe(0);
    const lines = out().trim().split("\n").map((l) => JSON.parse(l) as { type: string });
    expect(lines[0]?.type).toBe("run.started");
    expect(lines.at(-1)?.type).toBe("run.finished");
  });

  it("reports a clear error when the file is missing", async () => {
    const { io, err } = mkIo();
    expect(await runCommand("does-not-exist.ts", io)).toBe(1);
    expect(err()).toContain("not found");
  });

  it("auto-selects the GitHub reporter and writes a job summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fw-gha-"));
    const summary = join(dir, "summary.md");
    const { io, out } = mkIo({ env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary } });
    try {
      expect(await runCommand(fixture, io)).toBe(0);
      expect(out()).toContain("::group::Greet");
      expect(out()).toContain("::endgroup::");
      expect(await readFile(summary, "utf8")).toContain("## FlowWright — fixture");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes a JUnit report when --junit is given", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fw-junit-"));
    const out = join(dir, "report.xml");
    const { io } = mkIo();
    try {
      expect(await runCommand(fixture, io, { junit: out })).toBe(0);
      const xml = await readFile(out, "utf8");
      expect(xml).toContain("<testsuite");
      expect(xml).toContain('classname="fixture"');
      expect(xml).toContain('name="greet"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records run history; list and logs read it back", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "fw-history-"));
    try {
      expect(await runCommand(fixture, mkIo({ cwd }).io)).toBe(0);

      const list = mkIo({ cwd });
      expect(await listCommand(list.io)).toBe(0);
      expect(list.out()).toContain("fixture");
      expect(list.out()).toContain("success");

      const logs = mkIo({ cwd });
      expect(await logsCommand(logs.io, "latest", undefined)).toBe(0);
      expect(logs.out()).toContain("hi-from-fixture");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("a --junit path in a missing directory neither fails the run nor strands its history", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "fw-junit-"));
    try {
      const { io } = mkIo({ cwd });
      // reports/ does not exist: the write used to throw out of run.finished, failing a
      // green run and leaving the history row stuck at `running`.
      expect(await runCommand(fixture, io, { junit: join(cwd, "reports", "out.xml") })).toBe(0);
      expect(existsSync(join(cwd, "reports", "out.xml"))).toBe(true);

      const list = mkIo({ cwd });
      expect(await listCommand(list.io)).toBe(0);
      expect(list.out()).toContain("success");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("logs --stage matches the stage id or its display name", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "fw-stage-"));
    try {
      expect(await runCommand(fixture, mkIo({ cwd }).io)).toBe(0);

      const byId = mkIo({ cwd });
      expect(await logsCommand(byId.io, "latest", "greet")).toBe(0);
      expect(byId.out()).toContain("hi-from-fixture");

      const byName = mkIo({ cwd });
      expect(await logsCommand(byName.io, "latest", "Greet")).toBe(0);
      expect(byName.out()).toContain("hi-from-fixture");

      const miss = mkIo({ cwd });
      expect(await logsCommand(miss.io, "latest", "nope")).toBe(0);
      expect(miss.out()).not.toContain("hi-from-fixture");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("clean purges local run history", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "fw-clean-"));
    try {
      expect(await runCommand(fixture, mkIo({ cwd }).io)).toBe(0);
      expect(existsSync(join(cwd, ".flowwright", "state.db"))).toBe(true);

      const clean = mkIo({ cwd });
      expect(cleanCommand(clean.io, false)).toBe(0);
      expect(clean.out()).toContain("cleaned");
      expect(existsSync(join(cwd, ".flowwright", "state.db"))).toBe(false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("doctor checks the environment and validates the pipeline", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "fw-doctor-"));
    try {
      const { io, out } = mkIo({ cwd });
      expect(await doctorCommand(fixture, io)).toBe(0);
      expect(out()).toContain("loads and validates");
      expect(out()).toContain("ready");
      // doctor is a check, not a setup step — it must not create .flowwright/.
      expect(existsSync(join(cwd, ".flowwright"))).toBe(false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("explain --json emits the execution plan", async () => {
    const { io, out } = mkIo({ json: true });
    expect(await explainCommand(fixture, io)).toBe(0);
    const plan: { name: string; stages: { id: string }[] } = JSON.parse(out());
    expect(plan.name).toBe("fixture");
    expect(plan.stages.map((s) => s.id)).toContain("greet");
  });
});
