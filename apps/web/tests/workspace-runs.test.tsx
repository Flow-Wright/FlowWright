import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const workspaceRuns = vi.fn().mockResolvedValue({
  items: [
    { id: "run-2", pipeline: "api", status: "success", startedAt: 2000, finishedAt: 2100, durationMs: 100, exitCode: 0, gitBranch: "main", gitSha: null, projectId: "p1", workspaceId: "ws-a", triggeredBy: "alice", workerId: "w1", requiredLabels: [], requiredCapabilities: [], priority: 0 },
    { id: "run-1", pipeline: "web", status: "failed", startedAt: 1000, finishedAt: 1100, durationMs: 100, exitCode: 1, gitBranch: "dev", gitSha: null, projectId: "p2", workspaceId: "ws-a", triggeredBy: "schedule", workerId: null, requiredLabels: [], requiredCapabilities: [], priority: 0 },
  ],
  nextCursor: "Mg",
});

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  const ws = {
    id: "ws-a", slug: "team-a", name: "Team A", createdAt: 1, archived: false, role: "workspace_member",
    maxConcurrency: null, retentionDays: null, allowedLabels: [], artifactQuotaBytes: null,
    capabilities: { read: true, createProject: false, updateProject: false, deleteProject: false, triggerRun: true, cancelRun: true, retryRun: true, manageCredentials: false, manageMembers: false, manageSettings: false, archiveWorkspace: false, readActivity: true },
  };
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ authenticated: true, open: false, role: "member", id: "u-alice", name: "alice" }),
      workspaces: vi.fn().mockResolvedValue([ws]),
      workspaceProjects: vi.fn().mockResolvedValue({ items: [{ id: "p1", workspaceId: "ws-a", name: "api", repo: "https://x/api.git", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 1, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [], lastRun: null }], nextCursor: null }),
      workspaceRuns,
    },
  };
});

const { WorkspaceRunsPage } = await import("../src/features/runs/WorkspaceRunsPage");
const { WorkspaceProvider } = await import("../src/shared/lib/workspace-context");

function renderRuns(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/w/team-a/runs"]}>
        <Routes>
          <Route path="/w/:workspaceSlug/runs" element={<WorkspaceProvider><WorkspaceRunsPage /></WorkspaceProvider>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("WorkspaceRunsPage", () => {
  it("lists workspace runs newest-first and links to the scoped run detail", async () => {
    renderRuns();
    // The whole-row DataTable link is labelled "<pipeline> <run id>" for a stable,
    // unambiguous accessible name.
    const apiRow = await screen.findByRole("link", { name: "api run-2" });
    expect(apiRow.getAttribute("href")).toBe("/w/team-a/runs/run-2"); // newest, scoped URL
    expect(screen.getByRole("link", { name: "web run-1" }).getAttribute("href")).toBe("/w/team-a/runs/run-1");
    expect(screen.getByText("schedule")).toBeTruthy(); // trigger column for run-1
  });

  it("sends the status filter to the scoped runs query", async () => {
    renderRuns();
    await screen.findByRole("link", { name: "api run-2" });
    // The native <select> is now the Signal Select combobox: open it, pick "failed".
    fireEvent.click(screen.getByLabelText("Filter by status"));
    fireEvent.click(screen.getByRole("option", { name: "failed" }));
    await waitFor(() => expect(workspaceRuns).toHaveBeenCalledWith("ws-a", expect.objectContaining({ status: "failed" })));
  });
});
