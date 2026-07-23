import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const addWorkspaceMember = vi.fn().mockResolvedValue(undefined);
const createWorkspaceCredential = vi.fn().mockResolvedValue(undefined);
const deleteWorkspaceCredential = vi.fn().mockResolvedValue(undefined);
const updateWorkspace = vi.fn().mockResolvedValue(undefined);

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  const ws = {
    id: "ws-a", slug: "team-a", name: "Team A", createdAt: 1, archived: false, role: "workspace_admin",
    maxConcurrency: 4, retentionDays: null, allowedLabels: ["linux"], artifactQuotaBytes: 4096,
    capabilities: {
      read: true, createProject: true, updateProject: true, deleteProject: true,
      triggerRun: true, cancelRun: true, retryRun: true,       manageCredentials: true, manageMembers: true, manageSettings: true, archiveWorkspace: true, readActivity: true,
    },
  };
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ authenticated: true, open: false, id: "u-admin", name: "admin", role: "admin", permissions: ["workspace:read"] }),
      workspace: vi.fn().mockResolvedValue(ws),
      workspaceMembers: vi.fn().mockResolvedValue([{ workspaceId: "ws-a", userId: "u-alice", userName: "alice", role: "workspace_admin", createdAt: 1 }]),
      workspaceCredentials: vi.fn().mockResolvedValue([{ id: "cred-1", name: "NPM", type: "secretText", scopeKind: "workspace", scopeRef: "ws-a", provider: "builtin", allowedWorkerLabels: null, createdAt: 1, updatedAt: 1, lastUsedAt: null }]),
      workspaceUsage: vi.fn().mockResolvedValue({ workspaceId: "ws-a", runsTotal: 3, runsByStatus: { running: 1, success: 2 }, artifactBytes: 2048 }),
      workspaceAudit: vi.fn().mockResolvedValue([{ seq: 1, at: 1000, actor: "admin", action: "workspace.create", target: "ws-a", details: {} }]),
      workspaceProjects: vi.fn().mockResolvedValue({ items: [{ id: "p1", workspaceId: "ws-a", name: "api", repo: "https://x/api.git", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 1, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [], lastRun: null }], nextCursor: null }),
      addWorkspaceMember,
      createWorkspaceCredential,
      updateWorkspace,
      setWorkspaceMemberRole: vi.fn().mockResolvedValue(undefined),
      removeWorkspaceMember: vi.fn().mockResolvedValue(undefined),
      deleteWorkspaceCredential,
    },
  };
});

const { WorkspacePage } = await import("../src/features/workspaces/WorkspacePage");
const { ConfirmProvider } = await import("../src/shared/ui/ConfirmDialog");

function renderPage(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={["/workspaces/ws-a"]}>
          <Routes><Route path="/workspaces/:workspaceId" element={<WorkspacePage />} /></Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </QueryClientProvider>,
  );
}

describe("WorkspacePage (detail)", () => {
  it("shows the workspace, its projects, usage, settings, and activity", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: /Team A/ })).toBeTruthy();
    // Project list links to the project.
    const proj = await screen.findByRole("link", { name: "api" });
    expect(proj.getAttribute("href")).toBe("/w/team-a/projects/p1");
    // Usage KPI cards + settings reflect the workspace (runsTotal 3, artifacts 2 KB).
    expect(screen.getByText("Active runs")).toBeTruthy();
    expect(screen.getByText("2.0 KB")).toBeTruthy();
    expect(document.querySelector('.wsd-kpi-bar [data-progress-value="50"]')).toBeTruthy();
    expect((screen.getByLabelText("Max concurrent runs") as HTMLInputElement).value).toBe("4");
    // Workspace credential + activity render.
    expect(await screen.findByText("NPM")).toBeTruthy();
    expect(await screen.findByText("workspace.create")).toBeTruthy();
  });

  it("manages members + settings from the detail page", async () => {
    renderPage();
    await screen.findByRole("heading", { name: /Team A/ });
    // Add member: the header "Add member" button opens a modal; fill + submit there.
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("User id to add"), { target: { value: "u-bob" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add member" }));
    await waitFor(() => expect(addWorkspaceMember).toHaveBeenCalled());
    expect(addWorkspaceMember.mock.calls[0]?.[1]).toEqual({ userId: "u-bob", role: "workspace_member" });
    // Change the concurrency cap.
    fireEvent.change(screen.getByLabelText("Max concurrent runs"), { target: { value: "8" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Set" })[0]!);
    await waitFor(() => expect(updateWorkspace).toHaveBeenCalled());
    expect(updateWorkspace.mock.calls[0]).toEqual(["ws-a", { maxConcurrency: 8 }]);
  });

  it("shows credentials read-only with a Manage link to the dedicated page", async () => {
    renderPage();
    // The credential renders as a read-only row; create/rotate/delete moved to
    // the dedicated /w/:slug/credentials page.
    expect(await screen.findByText("NPM")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Manage/ }).getAttribute("href")).toBe("/w/team-a/credentials");
    expect(screen.queryByRole("button", { name: "Delete NPM" })).toBeNull();
    expect(screen.queryByLabelText("Credential value")).toBeNull();
  });
});
