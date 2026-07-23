import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { render, screen } from "@testing-library/react";
import type { MeDto } from "@flowwright/api-contract";

// A user signed in with a temporary password (forcePasswordChange) must be sent to
// /profile to change it — the server rejects every gated route until they do, so
// landing them anywhere else only produces confusing permission walls.
vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  const me: MeDto = { authenticated: true, open: false, id: "u1", name: "admin", role: "admin", permissions: ["users:admin"], forcePasswordChange: true };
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
      projects: vi.fn(empty),
      runs: vi.fn(empty),
      workers: vi.fn(empty),
      audit: vi.fn(empty),
      queue: vi.fn().mockResolvedValue({ queued: 0, running: 0, concurrency: 0 }),
      storage: vi.fn().mockResolvedValue({ artifacts: { count: 0, bytes: 0 }, cache: { entries: 0, bytes: 0 } }),
      health: vi.fn().mockResolvedValue({ status: "ok", uptimeMs: 1, schemaVersion: 5, version: "9.9.9", checks: { store: "ok" } }),
      config: vi.fn().mockResolvedValue({ auth: { mode: "required", configured: true, open: false, users: 1 }, security: { webhookConfigured: false, secretKeyConfigured: false, rateLimitConfigured: false }, infra: { port: 3000, portSource: "env" }, runtime: { workersMode: "in-process", concurrency: 1, workerProtocol: 1, logLevel: "info" }, retention: { gcAvailable: true } }),
      workspaces: vi.fn(empty),
      users: vi.fn(empty),
      mfaStatus: vi.fn().mockResolvedValue({ enabled: false, unusedRecoveryCodes: 0, canDisable: false }),
      listAccountIdentities: vi.fn(empty),
      listLinkableProviders: vi.fn(empty),
    },
  };
});

const { App } = await import("../src/app/App");

describe("forced password change", () => {
  it("redirects a temporary-password session to /profile", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/settings/users"]}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // The "New password" field is unique to ProfilePage — its presence proves the redirect.
    expect(await screen.findByLabelText("New password")).toBeTruthy();
  });
});
