import { describe, it, expect } from "vitest";
import { formatDuration, makeColor } from "../src/format.js";

describe("formatDuration", () => {
  it("formats sub-second, seconds, and minutes", () => {
    expect(formatDuration(250)).toBe("250ms");
    expect(formatDuration(1200)).toBe("1.2s");
    expect(formatDuration(65_000)).toBe("1m5s");
  });
});

describe("makeColor", () => {
  it("is a no-op when disabled", () => {
    expect(makeColor(false).green("x")).toBe("x");
  });
  it("wraps in ANSI when enabled", () => {
    expect(makeColor(true).green("x")).toBe("\x1b[32mx\x1b[0m");
  });
});
