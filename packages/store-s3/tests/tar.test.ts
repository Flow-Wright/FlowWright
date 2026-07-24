import { describe, it, expect } from "vitest";
import { cacheKeyHash } from "../src/tar.js";

describe("cacheKeyHash", () => {
  it("is stable + filesystem-safe", () => {
    expect(cacheKeyHash("deps:abc")).toBe(cacheKeyHash("deps:abc"));
    expect(cacheKeyHash("deps:abc")).toMatch(/^[0-9a-f]{32}$/);
    expect(cacheKeyHash("a")).not.toBe(cacheKeyHash("b"));
  });
});
