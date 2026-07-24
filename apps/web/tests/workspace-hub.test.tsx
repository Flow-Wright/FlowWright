import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const state = vi.hoisted(() => ({
  workspaces: [] as Array<Record<string, unknown>>,
  me: { authenticated: true, open: false, role: "admin", permissions: [], id: "u-admin", name: "admin" } as Record<string, unknown>,
}));

const caps = {
  read: true, createProject: true, updateProject: true, deleteProject: true, triggerRun: true, cancelRun: true,
  retryRun: true, manageCredentials: true, manageMembers: true, manageSettings: true, archiveWorkspace: true,
  readActivity: true, manageIntegrations: true,
};

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      unreadNotifications: vi.fn().mockResolvedValue({ unread: 0 }),
      activeAnnouncements: vi.fn().mockResolvedValue([]),
      me: vi.fn().mockImplementation(async () => state.me),
      config: vi.fn().mockResolvedValue({}),
      health: vi.fn().mockResolvedValue({ status: "ok", uptimeMs: 1, schemaVersion: 18, version: "test", checks: { store: "ok" } }),
      workspaces: vi.fn().mockImplementation(async () => state.workspaces),
      queue: vi.fn().mockResolvedValue({ concurrency: 1, running: 0, queued: 0 }),
      runs: vi.fn().mockResolvedValue([]),
    },
  };
});

const { App } = await import("../src/app/App");

function workspace(id: string, slug: string, name: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, slug, name, createdAt: 1, archived: false, role: "workspace_admin", maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null, capabilities: caps, ...over };
}

function renderHub(): void {
  cleanup(); // isolate successive renders within a single test
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/home"]}><App /></MemoryRouter></QueryClientProvider>);
}

beforeEach(() => {
  localStorage.clear();
  state.me = { authenticated: true, open: false, role: "admin", permissions: [], id: "u-admin", name: "admin" };
  state.workspaces = [workspace("ws-a", "team-a", "Team A"), workspace("ws-b", "team-b", "Team B")];
});

describe("workspace hub", () => {
  it("localizes the role instead of transforming the raw string", async () => {
    renderHub();
    // The hero-led home opens with a time-of-day greeting carrying the user's name.
    expect(await screen.findByRole("heading", { name: /Good (morning|afternoon|evening), admin/ })).toBeTruthy();
    // roleLabel(workspace_admin) → "admin"; the raw "workspace_admin" must not leak.
    expect(screen.queryByText(/workspace_admin/)).toBeNull();
    expect(screen.getAllByText(/admin/).length).toBeGreaterThan(0);
  });

  it("gives every workspace row an accessible open action containing its name", async () => {
    renderHub();
    expect(await screen.findByRole("link", { name: "Open Team A" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Team B" })).toBeTruthy();
  });

  it("gates the resume New project action on the createProject capability", async () => {
    // The New-project shortcut lives on the resume hero (the last-opened workspace).
    localStorage.setItem("fw.workspacePrefs.u-admin", JSON.stringify({ last: "team-a" }));
    renderHub();
    expect(await screen.findByRole("link", { name: "New project in Team A" })).toBeTruthy();

    // A last-opened workspace without the capability offers no New-project action.
    localStorage.setItem("fw.workspacePrefs.u-admin", JSON.stringify({ last: "team-b" }));
    state.workspaces = [
      workspace("ws-a", "team-a", "Team A"),
      workspace("ws-b", "team-b", "Team B", { role: "workspace_viewer", capabilities: { ...caps, createProject: false } }),
    ];
    renderHub();
    expect(await screen.findByRole("link", { name: "Open Team B" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New project in Team B" })).toBeNull();
  });

  it("keeps archived workspaces read-only in a separate region", async () => {
    state.workspaces = [
      workspace("ws-a", "team-a", "Team A"),
      workspace("ws-z", "team-z", "Team Z", { archived: true, capabilities: { ...caps, createProject: false } }),
    ];
    renderHub();
    const archived = await screen.findByText("Archived workspaces (1)");
    expect(archived).toBeTruthy();
    // Archived workspace is still openable but exposes no create action.
    expect(screen.getByRole("link", { name: "Open Team Z" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New project in Team Z" })).toBeNull();
  });

  it("shows search only above the threshold and filters by name or slug", async () => {
    renderHub();
    // Two workspaces → no search box.
    expect(await screen.findByRole("link", { name: "Open Team A" })).toBeTruthy();
    expect(screen.queryByRole("searchbox", { name: "Search workspaces" })).toBeNull();

    state.workspaces = Array.from({ length: 7 }, (_, i) => workspace(`ws-${i}`, `team-${i}`, `Team ${i}`));
    renderHub();
    const box = await screen.findByRole("searchbox", { name: "Search workspaces" });
    fireEvent.change(box, { target: { value: "team-3" } });
    expect(screen.getByRole("link", { name: "Open Team 3" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Team 4" })).toBeNull();
  });

  it("hides the instance-administration section from non-admins", async () => {
    renderHub();
    expect(await screen.findByRole("heading", { name: "Instance administration" })).toBeTruthy();

    state.me = { authenticated: true, open: false, role: "viewer", permissions: [], id: "u-viewer", name: "viewer" };
    state.workspaces = [workspace("ws-a", "team-a", "Team A", { role: "workspace_viewer" }), workspace("ws-b", "team-b", "Team B", { role: "workspace_viewer" })];
    renderHub();
    expect(await screen.findByRole("link", { name: "Open Team A" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Instance administration" })).toBeNull();
  });

  it("raises a pinned workspace to the top of the list", async () => {
    state.workspaces = [workspace("ws-a", "team-a", "Alpha"), workspace("ws-b", "team-b", "Zeta")];
    renderHub();
    await screen.findByRole("link", { name: "Open Alpha" });
    const names = (): (string | null)[] => Array.from(document.querySelectorAll(".hub-list .hub-row .name")).map((n) => n.textContent);
    expect(names()).toEqual(["Alpha", "Zeta"]);
    // Pin Zeta → it jumps ahead of Alpha.
    fireEvent.click(screen.getByRole("button", { name: "Pin Zeta" }));
    expect(names()).toEqual(["Zeta", "Alpha"]);
  });

  it("offers a resume hero when a valid last-opened workspace exists", async () => {
    localStorage.setItem("fw.workspacePrefs.u-admin", JSON.stringify({ last: "team-b" }));
    renderHub();
    expect(await screen.findByText("Continue where you left off")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open workspace" })).toBeTruthy();
    expect(document.querySelector(".hub-resume-name")?.textContent).toBe("Team B");
  });
});
