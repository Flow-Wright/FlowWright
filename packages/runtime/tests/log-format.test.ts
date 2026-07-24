import { describe, it, expect } from "vitest";
import { stripAnsi, stampLines } from "../src/run.js";

describe("stripAnsi", () => {
  it("removes color/sgr sequences, keeps text", () => {
    expect(stripAnsi("[36mhi[39m")).toBe("hi");
    expect(stripAnsi("[1m[32m✓ 35 tests passed[0m")).toBe("✓ 35 tests passed");
    expect(stripAnsi("plain text")).toBe("plain text");
  });
});

describe("stampLines", () => {
  const at = 0; // deterministic clock; prefix format is what matters, not the value

  it("prefixes each complete line and buffers a partial line across chunks", () => {
    const a = stampLines(at, "", "foo");
    expect(a.out).toBe(""); // no newline yet — held
    expect(a.tail).toBe("foo");
    const b = stampLines(at, a.tail, "bar\n");
    expect(b.tail).toBe("");
    expect(b.out).toMatch(/^\[\d{2}:\d{2}:\d{2}\] foobar\n$/);
    // exactly one stamped line
    expect(b.out.trimEnd().split("\n")).toHaveLength(1);
  });

  it("stamps every line in a multi-line chunk", () => {
    const r = stampLines(at, "", "one\ntwo\n");
    const lines = r.out.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[\d{2}:\d{2}:\d{2}\] one$/);
    expect(lines[1]).toMatch(/^\[\d{2}:\d{2}:\d{2}\] two$/);
    expect(r.tail).toBe("");
  });
});
