import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/shared/lib/api";

// vitest runs with import.meta.env.DEV === true, so parseApiResponse validates.
function mockFetch(body: unknown): ReturnType<typeof vi.fn> {
  return vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body } as unknown as Response);
}

describe("dev-only response validation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("accepts a valid /api/me response", async () => {
    vi.stubGlobal("fetch", mockFetch({ authenticated: true, open: true, role: "admin", permissions: ["run:read"] }));
    await expect(api.me()).resolves.toMatchObject({ role: "admin" });
  });

  it("throws on a drifted /api/me response (unknown role)", async () => {
    vi.stubGlobal("fetch", mockFetch({ authenticated: true, open: true, role: "superuser" }));
    await expect(api.me()).rejects.toThrow();
  });

  it("validates list responses like /api/workers", async () => {
    vi.stubGlobal("fetch", mockFetch([{ id: "w", host: "h", pid: "not-a-number" }]));
    await expect(api.workers()).rejects.toThrow();
  });

  it("accepts a valid /api/metrics/summary response and rejects drift", async () => {
    vi.stubGlobal("fetch", mockFetch({ windowDays: 7, successRate: 92, avgDurationMs: 1000, p95DurationMs: 5000, runs24h: 47, total: 120 }));
    await expect(api.metricsSummary()).resolves.toMatchObject({ successRate: 92 });
    vi.stubGlobal("fetch", mockFetch({ windowDays: 7, successRate: "lots" }));
    await expect(api.metricsSummary()).rejects.toThrow();
  });

  it("validates /api/search results", async () => {
    vi.stubGlobal("fetch", mockFetch({ runs: [{ id: "x", pipeline: "p", status: "failed", startedAt: 1, finishedAt: 2, durationMs: 3, exitCode: 1, gitBranch: null, gitSha: null, projectId: null, workspaceId: null, triggeredBy: null, workerId: null }] }));
    await expect(api.search("p")).resolves.toMatchObject({ runs: [{ id: "x" }] });
  });
});
