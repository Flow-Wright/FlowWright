import { describe, it, expect } from "vitest";
import { fmtDur, fmtTime, isTerminal } from "../src/shared/lib/util";

describe("fmtDur", () => {
  it("formats null, ms, seconds and minutes", () => {
    expect(fmtDur(null)).toBe("—");
    expect(fmtDur(0)).toBe("0ms");
    expect(fmtDur(450)).toBe("450ms");
    expect(fmtDur(1500)).toBe("1.5s");
    expect(fmtDur(95_000)).toBe("1m35s");
  });
});

describe("isTerminal", () => {
  it("treats queued/running as non-terminal", () => {
    expect(isTerminal("queued")).toBe(false);
    expect(isTerminal("running")).toBe(false);
    expect(isTerminal("success")).toBe(true);
    expect(isTerminal("failed")).toBe(true);
    expect(isTerminal("cancelled")).toBe(true);
  });
});

describe("fmtTime", () => {
  it("returns a locale string for an epoch", () => {
    expect(typeof fmtTime(0)).toBe("string");
  });
});
