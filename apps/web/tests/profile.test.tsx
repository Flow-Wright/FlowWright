import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { render, screen } from "@testing-library/react";
import type { MeDto } from "@flowwright/api-contract";

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  const me: MeDto = { authenticated: true, open: false, id: "u1", name: "alice", email: "alice@example.io", role: "admin", permissions: ["users:admin"] };
  const empty = (): Promise<never[]> => Promise.resolve([]);
  return {
    ...actual,
    api: {
      ...actual.api,
      unreadNotifications: vi.fn().mockResolvedValue({ unread: 0 }),
      activeAnnouncements: vi.fn().mockResolvedValue([]),
      notificationPreferences: vi.fn().mockResolvedValue({ items: [] }),
      notificationSubscriptions: vi.fn().mockResolvedValue([]),
      me: vi.fn().mockResolvedValue(me),
      projects: vi.fn(empty), runs: vi.fn(empty), workers: vi.fn(empty), audit: vi.fn(empty),
      queue: vi.fn().mockResolvedValue({ queued: 0, running: 0, concurrency: 0 }),
      storage: vi.fn().mockResolvedValue({ artifacts: { count: 0, bytes: 0 }, cache: { entries: 0, bytes: 0 } }),
      health: vi.fn().mockResolvedValue({ status: "ok", uptimeMs: 1, schemaVersion: 6, version: "9.9.9", checks: { store: "ok" } }),
      config: vi.fn().mockResolvedValue({}),
      workspaces: vi.fn(empty),
      mfaStatus: vi.fn().mockResolvedValue({ enabled: false, unusedRecoveryCodes: 0, canDisable: false }),
      listAccountIdentities: vi.fn(empty),
      listLinkableProviders: vi.fn(empty),
    },
  };
});

const { App } = await import("../src/app/App");

describe("ProfilePage", () => {
  it("shows editable account fields (prefilled), API token, and delete account", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/profile"]}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // The fields seed once /api/me resolves; wait on the value.
    expect(await screen.findByDisplayValue("alice")).toBeTruthy();
    expect(screen.getByDisplayValue("alice@example.io")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Generate API token" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete account" })).toBeTruthy();
    expect(screen.queryByText("Session", { exact: true })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });
});
