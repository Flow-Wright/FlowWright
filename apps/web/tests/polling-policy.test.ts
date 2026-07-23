import { describe, expect, it } from "vitest";
import { adaptivePollingInterval } from "../src/shared/lib/query";

describe("adaptive polling policy", () => {
  it("polls active operational data quickly", () => {
    expect(adaptivePollingInterval(true)).toBe(4000);
  });

  it("backs idle operational data off to thirty seconds", () => {
    expect(adaptivePollingInterval(false)).toBe(30000);
  });
});
