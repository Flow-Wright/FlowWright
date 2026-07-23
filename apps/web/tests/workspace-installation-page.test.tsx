/**
 * Installation repository browser (repo-first onboarding): lists repos, and
 * marks a linked repo as "Open project" vs. an unlinked one as "Create project".
 */
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";

const rescanInstallation = vi.fn().mockResolvedValue({ created: 2, archived: 0, skipped: 0, warnings: [] });

const installationRepositories = vi.fn().mockResolvedValue({
  items: [
    { providerRepositoryId: "100", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "https://github.com/acme/api.git", webUrl: "https://github.com/acme/api", defaultBranch: "main", visibility: "private", archived: false },
    { providerRepositoryId: "200", owner: "acme", name: "web", fullName: "acme/web", cloneUrl: "https://github.com/acme/web.git", webUrl: "https://github.com/acme/web", defaultBranch: "main", visibility: "public", archived: false },
  ],
  nextCursor: null,
});

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      workspaceInstallation: vi.fn().mockResolvedValue({ id: "inst-1", workspaceId: "ws-a", provider: "github", accountLogin: "acme", accountType: "organization", baseUrl: null, state: "active", permissions: { contents: "read" }, repositorySelection: "selected", repositoryCount: 2, createdAt: 1, updatedAt: 1, lastSyncAt: 2, autoScanEnabled: true, pipelinePath: "pipeline.ts", lastScanAt: 3, discoverPullRequests: false, syncMembers: false }),
      rescanInstallation: rescanInstallation,
      workspaceRepositoryLinks: vi.fn().mockResolvedValue([
        { projectId: "proj-api", workspaceId: "ws-a", installationId: "inst-1", provider: "github", providerRepositoryId: "100", repositoryFullName: "acme/api", defaultBranch: "main", pipelinePath: "pipeline.ts", triggers: null, createdAt: 1, updatedAt: 1 },
      ]),
      installationRepositories,
    },
  };
});

// The page reads the workspace from context; stub it to a manage-capable workspace.
vi.mock("../src/shared/lib/workspace-context", () => ({
  useWorkspaceContext: () => ({ id: "ws-a", slug: "team-a", name: "Team A", role: "workspace_admin", capabilities: { manageIntegrations: true } }),
}));

const { WorkspaceInstallationPage } = await import("../src/features/integrations/WorkspaceInstallationPage");
const { ConfirmProvider } = await import("../src/shared/ui/ConfirmDialog");

function renderPage(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={["/w/team-a/integrations/inst-1"]}>
          <Routes>
            <Route path="/w/:workspaceSlug/integrations/:installationId" element={<WorkspaceInstallationPage />} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </QueryClientProvider>,
  );
}

describe("WorkspaceInstallationPage", () => {
  it("lists repositories and distinguishes linked vs. unlinked", async () => {
    renderPage();
    expect(await screen.findByText("acme/api")).toBeTruthy();
    expect(screen.getByText("acme/web")).toBeTruthy();
    // acme/api is linked → "Open project"; acme/web is not → "Create project".
    expect(screen.getByRole("link", { name: "Open project" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create project" })).toBeTruthy();
  });

  it("shows the auto-onboard status and rescans on demand", async () => {
    renderPage();
    await screen.findByText("acme/api");
    // Auto-onboard is enabled → its toggle (the first checkbox) is checked and Rescan is offered.
    expect((screen.getAllByRole("checkbox")[0] as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Rescan/ }));
    await waitFor(() => expect(rescanInstallation).toHaveBeenCalledWith("ws-a", "inst-1"));
  });
});
