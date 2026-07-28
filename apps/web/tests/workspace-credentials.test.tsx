import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const createWorkspaceCredential = vi.fn().mockResolvedValue(undefined);
const deleteWorkspaceCredential = vi.fn().mockResolvedValue(undefined);

const CREDS = [
  { id: "cred-1", name: "NPM", type: "secretText", scopeKind: "workspace", scopeRef: "ws-a", provider: "builtin", allowedWorkerLabels: null, createdAt: 1, updatedAt: 1, lastUsedAt: null },
];

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      workspaceCredentials: vi.fn().mockResolvedValue(CREDS),
      createWorkspaceCredential,
      deleteWorkspaceCredential,
    },
  };
});

const { WorkspaceCredentials } = await import("../src/features/credentials/WorkspaceCredentials");
const { ConfirmProvider } = await import("../src/shared/ui/ConfirmDialog");

function renderPage(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <MemoryRouter>
          <WorkspaceCredentials workspace={{ id: "ws-a", name: "Team A" }} />
        </MemoryRouter>
      </ConfirmProvider>
    </QueryClientProvider>,
  );
}

describe("WorkspaceCredentials (full parity)", () => {
  it("creates a workspace-scoped credential via the typed modal (no explicit scope)", async () => {
    renderPage();
    expect(await screen.findByText("NPM")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /New credential/ }));
    // The scope picker is replaced by a fixed workspace indicator.
    // The list rows now carry the scope name too, so look inside the dialog.
    expect(await within(await screen.findByRole("dialog")).findByText(/Workspace · Team A/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Credential name"), { target: { value: "TOKEN" } });
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "s3cr3t" } });
    fireEvent.click(screen.getByRole("button", { name: "Create credential" }));
    await waitFor(() => expect(createWorkspaceCredential).toHaveBeenCalled());
    expect(createWorkspaceCredential.mock.calls[0]).toEqual(["ws-a", { name: "TOKEN", type: "secretText", value: "s3cr3t" }]);
  });

  it("requires confirmation before deleting a credential", async () => {
    renderPage();
    await screen.findByText("NPM");
    fireEvent.click(screen.getByRole("button", { name: "Delete NPM" }));
    expect(await screen.findByRole("heading", { name: "Delete credential?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deleteWorkspaceCredential).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete NPM" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteWorkspaceCredential).toHaveBeenCalledWith("ws-a", "cred-1"));
  });
});
