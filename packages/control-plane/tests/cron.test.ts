import { describe, it, expect } from "vitest";
import { matchCron, validateCron } from "../src/cron.js";

// A fixed instant: Mon 2026-06-22 14:30 local time. getDay() => 1 (Monday).
const mon1430 = new Date(2026, 5, 22, 14, 30, 0);

describe("validateCron", () => {
  it("accepts well-formed expressions", () => {
    for (const ex of ["* * * * *", "*/5 * * * *", "0 0 1 1 0", "30 14 22 6 1", "0,15,30,45 * * * *", "0 9-17 * * 1-5"]) {
      expect(validateCron(ex)).toBeNull();
    }
  });

  it("rejects wrong field count and out-of-range values", () => {
    expect(validateCron("* * * *")).toMatch(/5 fields/);
    expect(validateCron("60 * * * *")).toMatch(/invalid/);
    expect(validateCron("* 24 * * *")).toMatch(/invalid/);
    expect(validateCron("* * * * 7")).toMatch(/invalid/);
    expect(validateCron("*/0 * * * *")).toMatch(/invalid/);
    expect(validateCron("5-2 * * * *")).toMatch(/invalid/);
  });
});

describe("matchCron", () => {
  it("matches a wildcard always", () => {
    expect(matchCron("* * * * *", mon1430)).toBe(true);
  });

  it("matches exact minute/hour and rejects others", () => {
    expect(matchCron("30 14 * * *", mon1430)).toBe(true);
    expect(matchCron("31 14 * * *", mon1430)).toBe(false);
    expect(matchCron("30 15 * * *", mon1430)).toBe(false);
  });

  it("matches step expressions", () => {
    expect(matchCron("*/15 * * * *", mon1430)).toBe(true); // 30 % 15 == 0
    expect(matchCron("*/7 * * * *", mon1430)).toBe(false); // 30 % 7 != 0
  });

  it("matches ranges and lists, including day-of-week", () => {
    expect(matchCron("0-45 9-17 * * 1-5", mon1430)).toBe(true); // Monday, 14:30
    expect(matchCron("30 14 * * 0", mon1430)).toBe(false); // Sunday only
    expect(matchCron("0,30 14 * * *", mon1430)).toBe(true);
  });

  it("matches day-of-month and month", () => {
    expect(matchCron("30 14 22 6 *", mon1430)).toBe(true);
    expect(matchCron("30 14 23 6 *", mon1430)).toBe(false);
    expect(matchCron("30 14 22 7 *", mon1430)).toBe(false);
  });

  it("throws on malformed expressions", () => {
    expect(() => matchCron("nope", mon1430)).toThrow();
  });
});
