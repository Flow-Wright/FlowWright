import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

// Same benign API stub as the routing tests so App mounts with empty data.
vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      unreadNotifications: vi.fn().mockResolvedValue({ unread: 0 }),
      activeAnnouncements: vi.fn().mockResolvedValue([]),
      projects: vi.fn().mockResolvedValue([{ id: "p1", name: "demo", repo: "https://x/y.git", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, lastRun: null }]),
      runs: vi.fn().mockResolvedValue([]),
      queue: vi.fn().mockResolvedValue({ concurrency: 1, running: 0, queued: 0 }),
      me: vi.fn().mockResolvedValue({ authenticated: true, open: true, role: "admin" }),
      workers: vi.fn().mockResolvedValue([]),
      audit: vi.fn().mockResolvedValue([]),
      metricsSummary: vi.fn().mockResolvedValue({ windowDays: 7, successRate: null, runs24h: 0, avgDurationMs: null, p95DurationMs: null, total: 0 }),
      storage: vi.fn().mockResolvedValue({ artifacts: { count: 0, bytes: 0 }, cache: { entries: 0, bytes: 0 } }),
      health: vi.fn().mockResolvedValue({ status: "ok", uptimeMs: 1, schemaVersion: 3, version: "9.9.9", checks: { store: "ok" } }),
      config: vi.fn().mockResolvedValue({}),
      workspaces: vi.fn().mockResolvedValue([]),
    },
  };
});

const { App } = await import("../src/app/App");

function renderApp(): { container: HTMLElement } {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/admin"]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("navigation drawer", () => {
  it("opens via the toggle and closes via the scrim", async () => {
    const { container } = renderApp();
    await screen.findByRole("link", { name: /Workers/ }); // admin sidebar mounted
    const sidebar = container.querySelector(".sidebar")!;
    const scrim = container.querySelector(".scrim")!;
    expect(sidebar.classList.contains("open")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));
    expect(sidebar.classList.contains("open")).toBe(true);
    expect(scrim.classList.contains("show")).toBe(true);

    fireEvent.click(scrim);
    expect(sidebar.classList.contains("open")).toBe(false);
  });

  it("closes when a navigation link is followed", async () => {
    const { container } = renderApp();
    await screen.findByRole("link", { name: /Workers/ });
    const sidebar = container.querySelector(".sidebar")!;
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));
    expect(sidebar.classList.contains("open")).toBe(true);

    fireEvent.click(screen.getByRole("link", { name: /Workers/ }));
    await waitFor(() => expect(sidebar.classList.contains("open")).toBe(false));
  });

  it("closes when exiting administration", async () => {
    const { container } = renderApp();
    await screen.findByRole("link", { name: "Exit administration" });
    fireEvent.click(screen.getByRole("button", { name: /open navigation/i }));
    expect(container.querySelector(".sidebar")?.classList.contains("open")).toBe(true);

    fireEvent.click(screen.getByRole("link", { name: "Exit administration" }));
    await waitFor(() => expect(container.querySelector(".scrim.show")).toBeNull());
  });

  it("toggles the desktop sidebar rail", async () => {
    const { container } = renderApp();
    await screen.findByRole("link", { name: /Workers/ });
    const app = container.querySelector("#app")!;
    const sidebar = container.querySelector(".sidebar")!;

    fireEvent.click(screen.getByRole("button", { name: /collapse sidebar/i }));
    expect(app.classList.contains("rail")).toBe(true);
    expect(sidebar.classList.contains("rail")).toBe(true);
    expect(screen.getByRole("button", { name: /expand sidebar/i })).toBeTruthy();
  });
});
