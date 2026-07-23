import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ authenticated: true, open: false, id: "u-admin", name: "admin", role: "admin", permissions: [] }),
      config: vi.fn().mockResolvedValue({}),
      workspaces: vi.fn().mockResolvedValue([{
        id: "ws-a", slug: "team-a", name: "Team A", createdAt: 1, archived: false, role: "workspace_admin",
        maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null,
        capabilities: { read: true, createProject: true, updateProject: true, deleteProject: true, triggerRun: true, cancelRun: true, retryRun: true, manageCredentials: true, manageMembers: true, manageSettings: true, archiveWorkspace: true, readActivity: true },
      }]),
      workspaceProjects: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    },
  };
});

const { ProjectsPage } = await import("../src/features/projects/ProjectsPage");
const { WorkspaceProvider } = await import("../src/shared/lib/workspace-context");
const { api } = await import("../src/shared/lib/api");

function Location(): JSX.Element {
  return <div data-testid="location">{useLocation().search}</div>;
}

function renderPage(initialEntry = "/w/team-a/projects"): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/w/:workspaceSlug/projects" element={<WorkspaceProvider><ProjectsPage /><Location /></WorkspaceProvider>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("project search", () => {
  beforeEach(() => vi.mocked(api.workspaceProjects).mockClear());

  it("updates URL state immediately and coalesces project requests", async () => {
    renderPage();
    const input = await screen.findByLabelText("Search projects");
    await waitFor(() => expect(api.workspaceProjects).toHaveBeenCalledTimes(1));
    vi.mocked(api.workspaceProjects).mockClear();

    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.change(input, { target: { value: "ap" } });
    fireEvent.change(input, { target: { value: "api" } });

    expect((input as HTMLInputElement).value).toBe("api");
    expect(screen.getByTestId("location").textContent).toBe("?q=api");
    expect(api.workspaceProjects).not.toHaveBeenCalled();
    await waitFor(() => expect(api.workspaceProjects).toHaveBeenCalledTimes(1));
    expect(api.workspaceProjects).toHaveBeenCalledWith("ws-a", { query: "api", archived: false });
  });

  it("loads a search URL immediately on initial render", async () => {
    renderPage("/w/team-a/projects?q=api");

    const input = await screen.findByLabelText("Search projects");
    expect((input as HTMLInputElement).value).toBe("api");
    await waitFor(() => expect(api.workspaceProjects).toHaveBeenCalledWith("ws-a", { query: "api", archived: false }));
  });
});
