import { afterEach, describe, expect, it, vi } from "vitest";
import { api, artifactDownloadUrl, artifactsArchiveUrl } from "../src/shared/lib/api";

describe("artifactDownloadUrl", () => {
  it("encodes each path segment but keeps the slashes", () => {
    expect(artifactDownloadUrl("r 1", "dist/app build.js")).toBe("/api/runs/r%201/artifacts/dist/app%20build.js");
  });
});

describe("artifactsArchiveUrl", () => {
  it("builds the tar.gz URL with an optional prefix", () => {
    expect(artifactsArchiveUrl("r1")).toBe("/api/runs/r1/artifacts.tgz");
    expect(artifactsArchiveUrl("r1", "dist/")).toBe("/api/runs/r1/artifacts.tgz?prefix=dist%2F");
  });
});

describe("api.artifacts", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("validates the artifact list response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [{ runId: "r1", stageId: "build", name: "dist/a.js", sizeBytes: 9, sha256: "ab", createdAt: 1 }],
    } as unknown as Response));
    const list = await api.artifacts("r1");
    expect(list.map((a) => a.name)).toEqual(["dist/a.js"]);
  });

  it("rejects a drifted artifact response (missing sha256)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [{ runId: "r1", stageId: "build", name: "x", sizeBytes: 1, createdAt: 1 }],
    } as unknown as Response));
    await expect(api.artifacts("r1")).rejects.toThrow();
  });
});

describe("api.tests", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("validates the test-results response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        suites: [{ name: "u", stageId: "test", artifact: "j.xml", tests: 1, failures: 1, errors: 0, skipped: 0, timeMs: 5, cases: [{ name: "t", classname: null, status: "failed", timeMs: 5, message: "nope" }] }],
        totals: { tests: 1, failures: 1, errors: 0, skipped: 0, timeMs: 5 },
      }),
    } as unknown as Response));
    const r = await api.tests("r1");
    expect(r.totals.failures).toBe(1);
    expect(r.suites[0]!.stageId).toBe("test");
  });
});
