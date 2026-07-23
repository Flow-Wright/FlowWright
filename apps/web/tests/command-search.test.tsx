import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Routes, Route, useLocation } from "react-router-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      // Global search is instance-admin only.
      me: vi.fn().mockResolvedValue({ authenticated: true, open: false, role: "admin", permissions: [], id: "u-admin", name: "admin" }),
      workspaceProjects: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      projects: vi.fn().mockResolvedValue([
        { id: "billing", name: "billing-service", repo: "https://github.com/acme/billing.git", branch: "main", file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, lastRun: { status: "running" } },
      ]),
      runs: vi.fn().mockResolvedValue([
        { id: "a3f8", pipeline: "api-gateway", status: "failed", startedAt: 0, finishedAt: 1, durationMs: 54000, exitCode: 1, gitBranch: "feat/auth", gitSha: null, projectId: "api", triggeredBy: "push", workerId: "w-2" },
      ]),
      workspaces: vi.fn().mockResolvedValue([{ id: "ws-a", slug: "team-a", name: "Team A", createdAt: 0, archived: false, role: "workspace_member", maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null, capabilities: { read: true, createProject: false, updateProject: false, deleteProject: false, triggerRun: true, cancelRun: true, retryRun: true, manageCredentials: false, manageMembers: false, manageSettings: false, archiveWorkspace: false, readActivity: true } }]),
      // Server-side run search: return the matching run for a non-empty query.
      search: vi.fn().mockImplementation(async (q: string) => ({
        runs: q.toLowerCase().includes("api")
          ? [{ id: "a3f8", pipeline: "api-gateway", status: "failed", startedAt: 0, finishedAt: 1, durationMs: 54000, exitCode: 1, gitBranch: "feat/auth", gitSha: null, projectId: "api", triggeredBy: "push", workerId: "w-2" }]
          : [],
      })),
      // Workspace-scoped run search.
      workspaceRunSearch: vi.fn().mockImplementation(async (_id: string, q: string) => ({
        runs: q.toLowerCase().includes("api")
          ? [{ id: "a3f8", pipeline: "api-gateway", status: "failed", startedAt: 0, finishedAt: 1, durationMs: 54000, exitCode: 1, gitBranch: "feat/auth", gitSha: null, projectId: "api", triggeredBy: "push", workerId: "w-2" }]
          : [],
      })),
    },
  };
});

const { CommandSearch } = await import("../src/layout/CommandSearch");
const { api } = await import("../src/shared/lib/api");

function Harness(): JSX.Element {
  const loc = useLocation();
  return (
    <>
      <CommandSearch />
      <div data-testid="path">{loc.pathname}</div>
    </>
  );
}

function renderSearch(path = "/runs"): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="*" element={<Harness />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("CommandSearch", () => {
  beforeEach(() => {
    vi.mocked(api.search).mockClear();
    vi.mocked(api.workspaceRunSearch).mockClear();
    vi.mocked(api.projects).mockClear();
    vi.mocked(api.workspaceProjects).mockClear();
  });

  it("does not fetch palette collections until it opens", async () => {
    renderSearch();
    await Promise.resolve();
    expect(api.projects).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "/" });
    await waitFor(() => expect(api.projects).toHaveBeenCalledTimes(1));
  });

  it("opens on '/', filters runs, and navigates to a hit", async () => {
    renderSearch();
    // Opens with the "/" shortcut.
    fireEvent.keyDown(window, { key: "/" });
    const input = await screen.findByPlaceholderText(/Search runs, projects, branches/);

    fireEvent.change(input, { target: { value: "api-gateway" } });
    const hit = await screen.findByRole("button", { name: /api-gateway/ });
    fireEvent.click(hit);

    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/runs/a3f8"));
  });

  it("inside a workspace, searches scoped runs and navigates to the scoped URL", async () => {
    renderSearch("/w/team-a/projects");
    fireEvent.keyDown(window, { key: "/" });
    const input = await screen.findByPlaceholderText(/Search runs, projects, branches/);
    fireEvent.change(input, { target: { value: "api-gateway" } });
    const hit = await screen.findByRole("button", { name: /api-gateway/ });
    fireEvent.click(hit);
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/w/team-a/runs/a3f8"));
  });

  it("closes on Escape", async () => {
    renderSearch();
    fireEvent.keyDown(window, { key: "/" });
    expect(await screen.findByPlaceholderText(/Search runs/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByPlaceholderText(/Search runs/)).toBeNull());
  });

  it("debounces request-backed run search while updating the input immediately", async () => {
    renderSearch();
    fireEvent.keyDown(window, { key: "/" });
    const input = await screen.findByPlaceholderText(/Search runs, projects, branches/);

    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.change(input, { target: { value: "ap" } });
    fireEvent.change(input, { target: { value: "api" } });

    expect((input as HTMLInputElement).value).toBe("api");
    expect(api.search).not.toHaveBeenCalled();
    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(1));
    expect(api.search).toHaveBeenCalledWith("api", 8);
  });

  it("cancels a pending search when the palette closes", async () => {
    renderSearch();
    fireEvent.keyDown(window, { key: "/" });
    const input = await screen.findByPlaceholderText(/Search runs, projects, branches/);
    fireEvent.change(input, { target: { value: "api" } });
    fireEvent.keyDown(window, { key: "Escape" });

    await new Promise((resolve) => window.setTimeout(resolve, 350));
    expect(api.search).not.toHaveBeenCalled();
  });
});
