import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const linkProjectRepository = vi.fn().mockResolvedValue({});

const INSTALLATIONS = [
  { id: "inst-1", workspaceId: "ws-a", provider: "github", accountLogin: "acme", accountType: "organization", baseUrl: null, state: "active", permissions: {}, repositorySelection: "selected", repositoryCount: 2, createdAt: 1, updatedAt: 1, lastSyncAt: 2 },
];
const REPOS = {
  items: [
    { providerRepositoryId: "100", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "u", webUrl: "w", defaultBranch: "main", visibility: "private", archived: false },
  ],
  nextCursor: null,
};

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      // No link yet → 404 → the hook resolves to null and shows the link form.
      projectRepositoryLink: vi.fn().mockRejectedValue(new actual.ApiRequestError(404, "not linked")),
      workspaceInstallations: vi.fn().mockResolvedValue(INSTALLATIONS),
      installationRepositories: vi.fn().mockResolvedValue(REPOS),
      linkProjectRepository,
    },
  };
});

const { ProjectRepositoryLink } = await import("../src/features/integrations/ProjectRepositoryLink");
const { ConfirmProvider } = await import("../src/shared/ui/ConfirmDialog");

function renderCmp(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <MemoryRouter>
          <ProjectRepositoryLink workspaceId="ws-a" projectId="p-1" defaultPipelinePath="pipeline.ts" canManage />
        </MemoryRouter>
      </ConfirmProvider>
    </QueryClientProvider>,
  );
}

describe("ProjectRepositoryLink", () => {
  it("links a discovered repository by immutable id", async () => {
    renderCmp();
    // The link form appears with the installation's repositories.
    const select = (await screen.findByRole("combobox", { name: /Repository/ })) as HTMLSelectElement;
    await waitFor(() => expect(screen.getByRole("option", { name: "acme/api" })).toBeTruthy());
    fireEvent.change(select, { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Link repository" }));
    await waitFor(() => expect(linkProjectRepository).toHaveBeenCalledWith("ws-a", "p-1", { installationId: "inst-1", providerRepositoryId: "100", pipelinePath: "pipeline.ts" }));
  });
});
