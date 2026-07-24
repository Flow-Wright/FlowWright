import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { fireEvent, render, screen } from "@testing-library/react";

// Stub the network layer so App's queries resolve to benign empty data while
// keeping ApiRequestError / apiErrorMessage real (App and Sidebar use them).
vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  const workspace = {
    id: "ws-a", slug: "team-a", name: "Team A", createdAt: 1, archived: false, role: "workspace_admin",
    maxConcurrency: null, retentionDays: null, allowedLabels: [], artifactQuotaBytes: null,
    capabilities: {
      read: true, createProject: true, updateProject: true, deleteProject: true,
      triggerRun: true, cancelRun: true, retryRun: true,       manageCredentials: true, manageMembers: true, manageSettings: true, archiveWorkspace: true, readActivity: true,
    },
  };
  return {
    ...actual,
    api: {
      ...actual.api,
      unreadNotifications: vi.fn().mockResolvedValue({ unread: 0 }),
      activeAnnouncements: vi.fn().mockResolvedValue([]),
      projects: vi.fn().mockResolvedValue([]),
      workspaces: vi.fn().mockResolvedValue([workspace]),
      workspaceProjects: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      workspaceMetrics: vi.fn().mockResolvedValue({ windowDays: 7, successRate: null, runs24h: 0, avgDurationMs: null, p95DurationMs: null }),
      workspaceUsage: vi.fn().mockResolvedValue({ workspaceId: "ws-a", runsTotal: 0, runsByStatus: {}, artifactBytes: 0 }),
      workspaceRuns: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      runs: vi.fn().mockResolvedValue([]),
      queue: vi.fn().mockResolvedValue({ concurrency: 1, running: 0, queued: 0 }),
      me: vi.fn().mockResolvedValue({ authenticated: true, open: true, role: "admin" }),
      workers: vi.fn().mockResolvedValue([]),
      audit: vi.fn().mockResolvedValue([]),
      metricsSummary: vi.fn().mockResolvedValue({ windowDays: 7, successRate: null, runs24h: 0, avgDurationMs: null, p95DurationMs: null, total: 0 }),
      storage: vi.fn().mockResolvedValue({ artifacts: { count: 0, bytes: 0 }, cache: { entries: 0, bytes: 0 } }),
      health: vi.fn().mockResolvedValue({ status: "ok", uptimeMs: 1, schemaVersion: 3, version: "9.9.9", checks: { store: "ok" } }),
      config: vi.fn().mockResolvedValue({}),
    },
  };
});

const { App } = await import("../src/app/App");

function renderAt(path: string): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("App routing", () => {
  it("redirects / to the only workspace's overview", async () => {
    renderAt("/");
    expect(await screen.findByText(/Workspace overview/)).toBeTruthy();
  });

  it("redirects the legacy /runs route into the active workspace", async () => {
    renderAt("/runs");
    expect(await screen.findByText(/Workspace overview/)).toBeTruthy();
  });

  it("shows the not-found page for an unknown route", async () => {
    renderAt("/does-not-exist");
    expect(await screen.findByText("Page not found")).toBeTruthy();
  });

  it("renders admin navigation links to the canonical /admin paths", async () => {
    renderAt("/admin");
    expect((await screen.findByRole("link", { name: /Workers/ })).getAttribute("href")).toBe("/admin/workers");
    expect(screen.getByRole("link", { name: /Audit/ }).getAttribute("href")).toBe("/admin/audit");
    expect(screen.getByRole("link", { name: /Server settings/ }).getAttribute("href")).toBe("/admin/settings");
    expect(screen.getByRole("link", { name: "Exit administration" }).getAttribute("href")).toBe("/");
  });

  it("exits administration through the workspace entry route", async () => {
    renderAt("/admin");
    fireEvent.click(await screen.findByRole("link", { name: "Exit administration" }));
    expect(await screen.findByText(/Workspace overview/)).toBeTruthy();
  });

  it("renders the profile inside the admin shell", async () => {
    renderAt("/admin/profile");
    expect(await screen.findByText("Your account, sign-in credentials, and personal API token.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Exit administration" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Workers/ }).getAttribute("href")).toBe("/admin/workers");
  });
});
