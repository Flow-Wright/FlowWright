import { describe, it, expect } from "vitest";
import { parseDuration } from "../src/duration.js";

describe("parseDuration", () => {
  it("parses units to milliseconds", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("10m")).toBe(600_000);
    expect(parseDuration("2h")).toBe(7_200_000);
  });

  it("defaults a bare number to milliseconds and allows decimals", () => {
    expect(parseDuration("250")).toBe(250);
    expect(parseDuration("1.5s")).toBe(1_500);
  });

  it("throws on garbage", () => {
    expect(() => parseDuration("soon")).toThrow(/invalid duration/);
    expect(() => parseDuration("")).toThrow(/invalid duration/);
  });
});
