import { describe, it, expect } from "vitest";
import { createLogger, parseLogLevel, silentLogger } from "../src/logger.js";

function capture(level?: "debug" | "info" | "warn" | "error") {
  const lines: string[] = [];
  const log = createLogger({ ...(level ? { level } : {}), write: (l) => lines.push(l), now: () => "T" });
  return { log, lines, records: () => lines.map((l) => JSON.parse(l)) };
}

describe("createLogger", () => {
  it("emits one JSON line per call with time, level, msg and fields", () => {
    const { log, records } = capture();
    log.info("hello", { a: 1 });
    expect(records()).toEqual([{ time: "T", level: "info", msg: "hello", a: 1 }]);
  });

  it("filters out records below the configured level", () => {
    const { log, lines } = capture("warn");
    log.debug("d");
    log.info("i");
    log.warn("w");
    log.error("e");
    expect(lines).toHaveLength(2);
    expect(lines.join("")).toContain("\"w\"");
    expect(lines.join("")).toContain("\"e\"");
  });

  it("child() binds correlation fields onto every line", () => {
    const { log, records } = capture();
    const child = log.child({ reqId: "req-1" });
    child.info("run.queued", { runId: "r1" });
    expect(records()[0]).toMatchObject({ reqId: "req-1", runId: "r1", msg: "run.queued" });
  });

  it("child bindings merge and later fields win", () => {
    const { log, records } = capture();
    log.child({ a: 1, b: 2 }).child({ b: 3 }).info("m", { c: 4 });
    expect(records()[0]).toMatchObject({ a: 1, b: 3, c: 4 });
  });
});

describe("silentLogger", () => {
  it("discards everything", () => {
    // No throw, no output sink — just confirm the API is a no-op.
    expect(() => silentLogger.info("x", { y: 1 })).not.toThrow();
    expect(silentLogger.child({ z: 1 })).toBe(silentLogger);
  });
});

describe("parseLogLevel", () => {
  it("accepts valid levels and falls back otherwise", () => {
    expect(parseLogLevel("debug")).toBe("debug");
    expect(parseLogLevel("nope")).toBe("info");
    expect(parseLogLevel(undefined, "warn")).toBe("warn");
  });
});
