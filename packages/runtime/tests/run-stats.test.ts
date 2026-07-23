import { describe, it, expect } from "vitest";
import { openRunStore } from "../src/index.js";

describe("searchRuns + summarizeRuns", () => {
  it("searches runs by id, pipeline, and branch (case-insensitive, escaped)", async () => {
    const store = await openRunStore(":memory:");
    await store.startRun({ id: "a3f8", pipeline: "api-gateway", startedAt: 30, gitBranch: "feat/auth" });
    await store.startRun({ id: "a3f9", pipeline: "web-app", startedAt: 20, gitBranch: "main" });
    await store.startRun({ id: "b100", pipeline: "billing-service", startedAt: 10, gitBranch: "main" });

    expect((await store.searchRuns("API")).map((r) => r.id)).toEqual(["a3f8"]); // pipeline, case-insensitive
    expect((await store.searchRuns("main")).map((r) => r.id)).toEqual(["a3f9", "b100"]); // branch, newest first
    expect((await store.searchRuns("a3f")).map((r) => r.id)).toEqual(["a3f8", "a3f9"]); // id prefix
    expect(await store.searchRuns("nomatch")).toEqual([]);
    // A literal `%` must not act as a wildcard.
    expect(await store.searchRuns("%")).toEqual([]);
    expect(await store.searchRuns("web", 0)).toEqual([]); // limit honoured
  });

  it("summarizes success rate, average and p95 duration within a window", async () => {
    const store = await openRunStore(":memory:");
    const now = 1_000_000;
    const mk = async (id: string, status: string, startedAt: number, durationMs: number): Promise<void> => {
      await store.startRun({ id, pipeline: "p", startedAt });
      await store.finishRun(id, { status, exitCode: status === "success" ? 0 : 1, finishedAt: startedAt + durationMs, durationMs });
    };
    // In-window decided runs: 4 success + 1 failed → 80% success.
    await mk("s1", "success", now - 1000, 10_000);
    await mk("s2", "success", now - 2000, 20_000);
    await mk("s3", "success", now - 3000, 30_000);
    await mk("s4", "success", now - 4000, 40_000);
    await mk("f1", "failed", now - 5000, 50_000);
    // Out of window — must be excluded.
    await mk("old", "success", now - 10 * 86_400_000, 999_000);

    const week = await store.summarizeRuns(now - 7 * 86_400_000);
    expect(week.total).toBe(5);
    expect(week.success).toBe(4);
    expect(week.failed).toBe(1);
    expect(week.avgDurationMs).toBe(30_000); // mean of 10..50k
    expect(week.p95DurationMs).toBe(40_000); // p95 index = floor(0.95*(5-1)) = 3 → 40k

    const empty = await store.summarizeRuns(now + 1000);
    expect(empty).toEqual({ total: 0, success: 0, failed: 0, avgDurationMs: null, p95DurationMs: null });
  });
});
