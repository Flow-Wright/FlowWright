import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { render, screen } from "@testing-library/react";

const compareRun = vi.fn();
vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return { ...actual, api: { ...actual.api, compareRun } };
});

const { ComparePage } = await import("../src/features/runs/ComparePage");

function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/runs/:runId/compare" element={<ComparePage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const sum = (id: string, status: string) => ({ id, pipeline: "p", status, startedAt: 0, finishedAt: 1, durationMs: 1000, exitCode: status === "success" ? 0 : 1, gitBranch: null, gitSha: null, projectId: "p1", triggeredBy: null, workerId: null });

describe("ComparePage", () => {
  it("renders the base→target summary and stage changes", async () => {
    compareRun.mockResolvedValue({
      base: sum("ok2", "success"),
      target: sum("bad", "failed"),
      durationDeltaMs: 400,
      stages: [
        { stageId: "build", name: "build", change: "unchanged", baseStatus: "success", baseDurationMs: 50, targetStatus: "success", targetDurationMs: 50, durationDeltaMs: 0 },
        { stageId: "test", name: "test", change: "status-changed", baseStatus: "success", baseDurationMs: 50, targetStatus: "failed", targetDurationMs: 50, durationDeltaMs: 0 },
      ],
    });
    renderAt("/runs/bad/compare");
    expect(await screen.findByText("status changed")).toBeTruthy();
    expect(screen.getByText("ok2")).toBeTruthy(); // base run id in the summary
    // The target id "bad" appears in both the breadcrumb and the summary.
    expect(screen.getAllByText("bad").length).toBeGreaterThan(0);
    expect(screen.getByText(/Stage changes \(1\)/)).toBeTruthy(); // one non-unchanged stage
    expect(compareRun).toHaveBeenCalledWith("bad", undefined);
  });

  it("shows a friendly message when there is no baseline (404)", async () => {
    const { ApiRequestError } = await import("../src/shared/lib/api");
    compareRun.mockRejectedValue(new ApiRequestError(404, "not found"));
    renderAt("/runs/lonely/compare");
    expect(await screen.findByText(/No earlier successful run/)).toBeTruthy();
  });
});
