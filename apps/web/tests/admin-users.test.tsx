import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const createUser = vi.fn().mockResolvedValue({ id: "usr-new", name: "dave", role: "member", token: "fw_brandnew" });
vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ authenticated: true, open: false, id: "u-admin", name: "alice", role: "admin", permissions: ["users:admin"] }),
      workspaces: vi.fn().mockResolvedValue([]),
      users: vi.fn().mockResolvedValue([
        { id: "u-admin", name: "alice", role: "admin", createdAt: 1 },
        { id: "u-viewer", name: "carol", role: "viewer", createdAt: 2 },
      ]),
      createUser,
      setUserRole: vi.fn().mockResolvedValue(undefined),
      deleteUser: vi.fn().mockResolvedValue(undefined),
      rotateUserToken: vi.fn().mockResolvedValue({ id: "u-admin", name: "alice", role: "admin", token: "fw_rotated" }),
    },
  };
});

const { AdminUsers } = await import("../src/features/settings/AdminUsers");

function renderUsers(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><AdminUsers /></QueryClientProvider>);
}

describe("AdminUsers", () => {
  it("lists users with role selects", async () => {
    renderUsers();
    expect(await screen.findByText("alice")).toBeTruthy();
    expect(screen.getByText("carol")).toBeTruthy();
    // The role picker is the Signal Select; its trigger shows the current value.
    const roleSelect = screen.getByRole("combobox", { name: "Role for alice" });
    expect(roleSelect.textContent).toContain("admin");
  });

  it("creates a user and reveals the token once", async () => {
    renderUsers();
    await screen.findByText("alice");
    fireEvent.change(screen.getByLabelText("New user name"), { target: { value: "dave" } });
    fireEvent.click(screen.getByRole("button", { name: "Add user" }));
    await waitFor(() => expect(createUser).toHaveBeenCalled());
    expect(createUser.mock.calls[0]?.[0]).toEqual({ name: "dave", role: "member" });
    // The one-time token is shown.
    expect(await screen.findByText("fw_brandnew")).toBeTruthy();
    expect(screen.getByText(/won’t be shown again/)).toBeTruthy();
  });
});
