import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const createWorkspace = vi.fn().mockResolvedValue({ id: "ws-new", slug: "new", name: "New", createdAt: 1, archived: false });

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ authenticated: true, open: false, role: "admin", permissions: ["workspace:read", "workspace:create"], id: "u-admin", name: "admin" }),
      workspaces: vi.fn().mockResolvedValue([
        { id: "ws-a", slug: "team-a", name: "Team A", createdAt: 1, archived: false, role: "instance_admin", maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: 4096 },
        { id: "ws-b", slug: "team-b", name: "Team B", createdAt: 2, archived: false, role: "workspace_viewer", maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null },
      ]),
      projects: vi.fn().mockResolvedValue([{ id: "p1", workspaceId: "ws-a", name: "api", repo: "https://x/api.git", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 1, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [], lastRun: null }]),
      workspaceUsage: vi.fn().mockResolvedValue({ workspaceId: "ws-a", runsTotal: 0, runsByStatus: {}, artifactBytes: 3584 }),
      createWorkspace,
    },
  };
});

const { WorkspacesPage } = await import("../src/features/workspaces/WorkspacesPage");

function renderPage(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter><WorkspacesPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("WorkspacesPage (list)", () => {
  it("lists workspaces as rows with role + project count, linking to detail", async () => {
    renderPage();
    const teamA = await screen.findByRole("link", { name: "Team A" });
    expect(teamA.getAttribute("href")).toBe("/admin/workspaces/ws-a");
    expect(screen.getByText("Team B")).toBeTruthy();
    expect(screen.getByText("instance admin")).toBeTruthy();
    expect(screen.getByText("viewer")).toBeTruthy();
    await waitFor(() => expect(document.querySelector('.ws-bar [data-progress-value="88"].warn')).toBeTruthy());
  });

  it("creates a workspace (admins only)", async () => {
    renderPage();
    await screen.findByText("Team A");
    fireEvent.click(screen.getByRole("button", { name: /New workspace/ })); // opens the create modal
    fireEvent.change(screen.getByLabelText("Workspace slug"), { target: { value: "platform" } });
    fireEvent.change(screen.getByLabelText("Workspace name"), { target: { value: "Platform" } });
    fireEvent.click(screen.getByRole("button", { name: /Create workspace/ }));
    await waitFor(() => expect(createWorkspace).toHaveBeenCalled());
    expect(createWorkspace.mock.calls[0]?.[0]).toEqual({ slug: "platform", name: "Platform" });
  });
});
