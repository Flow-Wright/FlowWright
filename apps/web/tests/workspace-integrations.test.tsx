import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const connectInstallation = vi.fn().mockResolvedValue({});
const syncInstallation = vi.fn().mockResolvedValue({});
const disconnectInstallation = vi.fn().mockResolvedValue(undefined);
const providerInstallUrl = vi.fn().mockResolvedValue({ url: "https://github.com/apps/flowwright-ci/installations/new?state=abc" });

const INSTALLATIONS = [
  { id: "inst-1", workspaceId: "ws-a", provider: "github", configId: "github", accountLogin: "acme", accountType: "organization", baseUrl: null, state: "active", permissions: { contents: "read" }, repositorySelection: "selected", repositoryCount: 3, createdAt: 1, updatedAt: 1, lastSyncAt: 2 },
];
const PROVIDERS = [{ id: "github", provider: "github", label: null, displayName: "GitHub", capabilities: { commitStatus: true, richChecks: true, pullRequestComments: true, repositoryDiscovery: true, fileDiscovery: true } }];

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ authenticated: true, open: false, id: "u-admin", name: "admin", role: "admin", permissions: ["workspace:read"] }),
      workspaceInstallations: vi.fn().mockResolvedValue(INSTALLATIONS),
      workspaceProviders: vi.fn().mockResolvedValue(PROVIDERS),
      workspaceDeliveries: vi.fn().mockResolvedValue([]),
      connectInstallation,
      syncInstallation,
      disconnectInstallation,
      providerInstallUrl,
    },
  };
});

const { WorkspaceIntegrations } = await import("../src/features/integrations/WorkspaceIntegrations");
const { ConfirmProvider } = await import("../src/shared/ui/ConfirmDialog");

function renderPage(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <MemoryRouter>
          <WorkspaceIntegrations workspace={{ id: "ws-a", name: "Team A", slug: "team-a" }} />
        </MemoryRouter>
      </ConfirmProvider>
    </QueryClientProvider>,
  );
}

describe("WorkspaceIntegrations", () => {
  it("lists connected installations with state and repository count", async () => {
    renderPage();
    expect(await screen.findByText("acme")).toBeTruthy();
    expect(screen.getByText("active")).toBeTruthy();
    expect(screen.getByText(/3 repositories/)).toBeTruthy();
  });

  it("syncs an installation", async () => {
    renderPage();
    await screen.findByText("acme");
    fireEvent.click(screen.getByRole("button", { name: /Sync/ }));
    await waitFor(() => expect(syncInstallation).toHaveBeenCalledWith("ws-a", "inst-1"));
  });

  it("starts a GitHub redirect install from the connect modal", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    renderPage();
    await screen.findByText("acme");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    // GitHub is redirect-capable: its card's primary action goes to the provider.
    fireEvent.click(await screen.findByRole("button", { name: "Connect GitHub" }));
    // Org installs auto-onboard server-side, so the manual install carries no opt-in intent.
    await waitFor(() => expect(providerInstallUrl).toHaveBeenCalledWith("ws-a", "github", undefined));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://github.com/apps/flowwright-ci/installations/new?state=abc"));
    assign.mockRestore();
  });

  it("connects by installation id through the advanced path", async () => {
    renderPage();
    await screen.findByText("acme");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    fireEvent.click(await screen.findByRole("button", { name: /Advanced: connect by installation id/ }));
    fireEvent.change(screen.getByPlaceholderText("provider installation id"), { target: { value: "42" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Connect" }).at(-1)!);
    await waitFor(() => expect(connectInstallation).toHaveBeenCalledWith("ws-a", "github", { providerInstallationId: "42" }));
  });

  it("requires confirmation before disconnecting", async () => {
    renderPage();
    await screen.findByText("acme");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(await screen.findByRole("heading", { name: "Disconnect installation?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(disconnectInstallation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect installation" }));
    await waitFor(() => expect(disconnectInstallation).toHaveBeenCalledWith("ws-a", "inst-1"));
  });
});
