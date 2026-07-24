import { afterEach, expect, test } from "vitest";
import { formatDateTime, resolveTimeZone, setDisplayTimeZone } from "../src/i18n/format";

afterEach(() => setDisplayTimeZone(undefined));

// 2021-01-01T00:00:00Z — the wall-clock date differs across these zones, so the
// chosen display timezone must actually change the rendered string.
const ms = Date.UTC(2021, 0, 1, 0, 0, 0);

test("display timezone changes the rendered time", () => {
  setDisplayTimeZone("America/New_York");
  const ny = formatDateTime(ms);
  setDisplayTimeZone("Asia/Tokyo");
  const tokyo = formatDateTime(ms);
  expect(ny).not.toEqual(tokyo);
});

test("an invalid timezone is ignored (no throw, falls back to browser)", () => {
  setDisplayTimeZone("Not/AZone");
  expect(() => formatDateTime(ms)).not.toThrow();
});

test("resolveTimeZone precedence: account > device > server > undefined", () => {
  expect(resolveTimeZone({ account: "A", device: "D", server: "S" })).toBe("A");
  expect(resolveTimeZone({ account: null, device: "D", server: "S" })).toBe("D");
  expect(resolveTimeZone({ device: "", server: "S" })).toBe("S");
  expect(resolveTimeZone({ account: null, device: null, server: null })).toBeUndefined();
});
