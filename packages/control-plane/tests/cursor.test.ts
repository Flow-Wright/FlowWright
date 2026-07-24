import { describe, it, expect } from "vitest";
import { encodeCursor, decodeCursor } from "../src/cursor.js";

describe("cursor", () => {
  it("round-trips arbitrary payloads", () => {
    for (const payload of ["0", "42", "1720000000000:abc-123", "", "a:b:c"]) {
      expect(decodeCursor(encodeCursor(payload))).toBe(payload === "" ? null : payload);
    }
  });

  it("returns null for absent cursors", () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor(null)).toBeNull();
    expect(decodeCursor("")).toBeNull();
  });

  it("returns null (never throws) for malformed base64url", () => {
    expect(decodeCursor("!!!not base64!!!")).toBeNull();
    expect(decodeCursor("with spaces")).toBeNull();
    expect(decodeCursor("padding==are==wrong")).toBeNull();
  });
});
