import { describe, expect, it } from "vitest";
import { newId, newSecretToken } from "./ids.js";

describe("newId", () => {
  it("is `<prefix>-<hex>` with 2 hex chars per byte", () => {
    const id = newId("ws", 5);
    expect(id).toMatch(/^ws-[0-9a-f]{10}$/);
  });
});

describe("newSecretToken", () => {
  it("prefixes hex tokens with no separator", () => {
    expect(newSecretToken("fw_", 24, "hex")).toMatch(/^fw_[0-9a-f]{48}$/);
  });
  it("encodes base64url and supports an empty prefix", () => {
    const t = newSecretToken("", 24, "base64url");
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(t, "base64url").length).toBe(24);
  });
});
