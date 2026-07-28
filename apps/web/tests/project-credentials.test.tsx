import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const createCredential = vi.fn().mockResolvedValue({ id: "cred-2", name: "TOKEN" });
const deleteCredential = vi.fn().mockResolvedValue(undefined);
const listCredentials = vi.fn();

const CREDS = [
  { id: "cred-1", name: "NPM", type: "secretText", scopeKind: "project", scopeRef: "proj-a", provider: "builtin", allowedWorkerLabels: null, createdAt: 1, updatedAt: 1, lastUsedAt: null },
];

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      // The screen now reads the caller's permissions: create/rotate/delete here
      // go through the instance-wide credential routes.
      me: vi.fn().mockResolvedValue({ authenticated: true, open: false, id: "u-admin", name: "alice", role: "admin", permissions: ["credential:read", "credential:write"] }),
      listCredentials: (projectId?: string) => (listCredentials(projectId), Promise.resolve(CREDS)),
      createCredential,
      deleteCredential,
    },
  };
});

const { ProjectCredentials } = await import("../src/features/credentials/ProjectCredentials");
const { ConfirmProvider } = await import("../src/shared/ui/ConfirmDialog");

function renderPage(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <MemoryRouter>
          <ProjectCredentials project={{ id: "proj-a", name: "Web" }} />
        </MemoryRouter>
      </ConfirmProvider>
    </QueryClientProvider>,
  );
}


describe("ProjectCredentials (full parity)", () => {
  it("lists only this project's credentials", async () => {
    renderPage();
    expect(await screen.findByText("NPM")).toBeTruthy();
    expect(listCredentials).toHaveBeenCalledWith("proj-a");
  });

  it("creates a project-scoped credential via the typed modal (explicit project scope)", async () => {
    renderPage();
    await screen.findByText("NPM");
    fireEvent.click(screen.getByRole("button", { name: /New credential/ }));
    // The scope picker is replaced by a fixed project indicator.
    // The list rows now carry the scope name too, so look inside the dialog.
    expect(await within(await screen.findByRole("dialog")).findByText(/Project · Web/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Credential name"), { target: { value: "TOKEN" } });
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "s3cr3t" } });
    fireEvent.click(screen.getByRole("button", { name: "Create credential" }));
    await waitFor(() => expect(createCredential).toHaveBeenCalled());
    expect(createCredential.mock.calls[0]?.[0]).toEqual({
      name: "TOKEN",
      type: "secretText",
      scope: { kind: "project", projectId: "proj-a" },
      value: "s3cr3t",
    });
  });

  it("requires confirmation before deleting a credential", async () => {
    renderPage();
    await screen.findByText("NPM");
    fireEvent.click(screen.getByRole("button", { name: "Delete NPM" }));
    expect(await screen.findByRole("heading", { name: "Delete credential?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deleteCredential).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete NPM" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteCredential).toHaveBeenCalledWith("cred-1"));
  });
});
