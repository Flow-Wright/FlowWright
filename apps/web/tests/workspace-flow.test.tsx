import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const state = vi.hoisted(() => ({
  create: vi.fn(),
  workspaces: [] as Array<Record<string, unknown>>,
  me: { authenticated: true, open: false, role: "admin", permissions: [], id: "u-admin", name: "admin" } as Record<string, unknown>,
}));

const capabilities = {
  read: true, createProject: true, updateProject: true, deleteProject: true,
  triggerRun: true, cancelRun: true, retryRun: true,   manageCredentials: true, manageMembers: true, manageSettings: true, archiveWorkspace: true, readActivity: true,
};
const project = {
  id: "p1", workspaceId: "ws-a", name: "API", repo: "https://example.test/api.git",
  branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false,
  createdAt: 1, requiredLabels: [], requiredCapabilities: [], priority: 0,
  maxConcurrency: null, preferredLabels: [],
};

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      unreadNotifications: vi.fn().mockResolvedValue({ unread: 0 }),
      activeAnnouncements: vi.fn().mockResolvedValue([]),
      notificationPreferences: vi.fn().mockResolvedValue({ items: [] }),
      notificationSubscriptions: vi.fn().mockResolvedValue([]),
      me: vi.fn().mockImplementation(async () => state.me),
      config: vi.fn().mockResolvedValue({}),
      health: vi.fn().mockResolvedValue({ status: "ok", uptimeMs: 1, schemaVersion: 18, version: "test", checks: { store: "ok" } }),
      workspaces: vi.fn().mockImplementation(async () => state.workspaces),
      workspaceProjects: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      workspaceProject: vi.fn().mockResolvedValue({ project, runs: [] }),
      workspaceMetrics: vi.fn().mockResolvedValue({ windowDays: 7, successRate: null, runs24h: 0, avgDurationMs: null, p95DurationMs: null }),
      workspaceUsage: vi.fn().mockResolvedValue({ workspaceId: "ws-a", runsTotal: 0, runsByStatus: {}, artifactBytes: 0 }),
      workspaceRuns: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      createWorkspaceProject: state.create,
      project: vi.fn().mockResolvedValue({ project, runs: [] }),
      projects: vi.fn().mockResolvedValue([]),
      runs: vi.fn().mockResolvedValue([]),
      queue: vi.fn().mockResolvedValue({ concurrency: 1, running: 0, queued: 0 }),
      storage: vi.fn().mockResolvedValue({ artifacts: { count: 0, bytes: 0 }, cache: { entries: 0, bytes: 0 } }),
      workers: vi.fn().mockResolvedValue([]),
    },
  };
});

const { App } = await import("../src/app/App");

function workspace(id: string, slug: string, name: string): Record<string, unknown> {
  return { id, slug, name, createdAt: 1, archived: false, role: "workspace_admin", maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null, capabilities };
}

function renderAt(path: string): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider>);
}

beforeEach(() => {
  localStorage.clear();
  state.create.mockReset().mockResolvedValue({ ...project, lastRun: null });
  state.me = { authenticated: true, open: false, role: "admin", permissions: [], id: "u-admin", name: "admin" };
  state.workspaces = [workspace("ws-a", "team-a", "Team A")];
});

describe("workspace-centered project flow", () => {
  it("sends a multi-workspace user without a valid preference to the selector", async () => {
    state.workspaces = [workspace("ws-a", "team-a", "Team A"), workspace("ws-b", "team-b", "Team B")];
    renderAt("/");
    expect(await screen.findByRole("heading", { name: "Your workspaces" })).toBeTruthy();
  });

  it("resumes a valid last-opened workspace for a multi-workspace user", async () => {
    state.workspaces = [workspace("ws-a", "team-a", "Team A"), workspace("ws-b", "team-b", "Team B")];
    localStorage.setItem("fw.workspacePrefs.u-admin", JSON.stringify({ last: "team-b" }));
    renderAt("/");
    // Lands in Team B directly (switcher shows the active workspace) — no hub.
    expect(await screen.findByRole("button", { name: /Team B/ })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Your workspaces" })).toBeNull();
  });

  it("ignores a stale last-opened preference and shows the selector", async () => {
    state.workspaces = [workspace("ws-a", "team-a", "Team A"), workspace("ws-b", "team-b", "Team B")];
    localStorage.setItem("fw.workspacePrefs.u-admin", JSON.stringify({ last: "gone" }));
    renderAt("/");
    expect(await screen.findByRole("heading", { name: "Your workspaces" })).toBeTruthy();
  });

  it("shows workspace creation to an admin with no workspaces", async () => {
    state.workspaces = [];
    renderAt("/");
    expect(await screen.findByRole("heading", { name: "Workspaces" })).toBeTruthy();
  });

  it("shows invitation-required state to a non-admin with no workspaces", async () => {
    state.workspaces = [];
    state.me = { authenticated: true, open: false, role: "viewer", permissions: [], id: "u-viewer", name: "viewer" };
    renderAt("/");
    expect(await screen.findByRole("heading", { name: "Workspace required" })).toBeTruthy();
  });

  it("creates in the route workspace and opens the canonical detail", async () => {
    renderAt("/w/team-a/projects/new");
    // The destination workspace is fixed context, shown (not a selectable field).
    expect(await screen.findByText("Creating in workspace")).toBeTruthy();
    expect(screen.getByText(/Will live in/).textContent).toContain("Team A");
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "API" } });
    fireEvent.change(screen.getByLabelText("Git repository URL"), { target: { value: "https://example.test/api.git" } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(state.create).toHaveBeenCalled());
    expect(state.create.mock.calls[0]?.[0]).toBe("ws-a");
    expect(state.create.mock.calls[0]?.[1]).not.toHaveProperty("workspaceId");
    expect(await screen.findByRole("heading", { name: /^API/ })).toBeTruthy();
  });

  it("redirects a legacy project URL to its workspace context", async () => {
    renderAt("/projects/p1");
    expect(await screen.findByRole("heading", { name: /^API/ })).toBeTruthy();
  });

  it("splits project detail into capability-gated subroute tabs", async () => {
    renderAt("/w/team-a/projects/p1");
    expect(await screen.findByRole("heading", { name: /^API/ })).toBeTruthy();
    const subnav = within(screen.getByRole("navigation", { name: "Project sections" }));
    // Admin sees every tab, each a deep-linkable subroute. Configuration is no
    // longer a subroute — it opens as an edit modal from the header instead.
    expect(subnav.getByRole("link", { name: "Overview" }).getAttribute("href")).toBe("/w/team-a/projects/p1");
    expect(subnav.getByRole("link", { name: "Runs" }).getAttribute("href")).toBe("/w/team-a/projects/p1/runs");
    expect(subnav.getByRole("link", { name: "Credentials" }).getAttribute("href")).toBe("/w/team-a/projects/p1/credentials");
    expect(subnav.getByRole("link", { name: "Triggers" }).getAttribute("href")).toBe("/w/team-a/projects/p1/triggers");
  });

  it("switches only between concrete workspaces", async () => {
    state.workspaces = [workspace("ws-a", "team-a", "Team A"), workspace("ws-b", "team-b", "Team B")];
    renderAt("/w/team-a/projects");
    // The switcher is a menu button showing the active workspace, not a select.
    const switcher = await screen.findByRole("button", { name: /Team A/ });
    fireEvent.click(switcher);
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([expect.stringContaining("Team A"), expect.stringContaining("Team B")]);
    expect(screen.queryByText(/All workspaces/i)).toBeNull();
    // Choosing another workspace navigates into it; the button now shows it.
    fireEvent.click(items.find((i) => i.textContent?.includes("Team B"))!);
    await waitFor(() => expect(screen.getByRole("button", { name: /Team B/ })).toBeTruthy());
  });

  it("uses server capabilities instead of role strings for project actions", async () => {
    const viewer = workspace("ws-a", "team-a", "Team A");
    viewer.role = "workspace_viewer";
    viewer.capabilities = { ...capabilities, createProject: false, updateProject: false, deleteProject: false, triggerRun: false, cancelRun: false, retryRun: false, manageCredentials: false, manageMembers: false, manageSettings: false, archiveWorkspace: false };
    state.workspaces = [viewer];
    renderAt("/w/team-a/projects/p1");
    expect(await screen.findByRole("heading", { name: "API" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Run now|Edit|Archive|Delete/ })).toBeNull();
  });

  it("keeps an archived workspace readable but removes project mutations", async () => {
    const archived = workspace("ws-a", "team-a", "Team A");
    archived.archived = true;
    archived.capabilities = { ...capabilities, createProject: false, updateProject: false, deleteProject: false, triggerRun: false, cancelRun: false, retryRun: false, manageCredentials: false, manageMembers: false, manageSettings: false, archiveWorkspace: true };
    state.workspaces = [archived];
    renderAt("/w/team-a/projects/p1");
    expect(await screen.findByRole("heading", { name: "API" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Run now|Edit|Archive|Delete/ })).toBeNull();
  });
});
