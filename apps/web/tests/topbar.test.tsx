import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { MeDto } from "@flowwright/api-contract";

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return { ...actual, api: { ...actual.api, unreadNotifications: vi.fn().mockResolvedValue({ unread: 0 }),
      activeAnnouncements: vi.fn().mockResolvedValue([]), me: vi.fn().mockResolvedValue({ authenticated: true, open: false, role: "viewer", permissions: [] }), queue: vi.fn().mockResolvedValue({ queued: 0, running: 0, concurrency: 1 }), projects: vi.fn().mockResolvedValue([]), runs: vi.fn().mockResolvedValue([]), workspaces: vi.fn().mockResolvedValue([]) } };
});

const { TopBar } = await import("../src/layout/TopBar");

const me = (over: Partial<MeDto>): UseQueryResult<MeDto> =>
  ({ isLoading: false, error: null, data: { authenticated: true, open: false, role: "viewer", permissions: [], ...over } } as unknown as UseQueryResult<MeDto>);

function renderTop(query: UseQueryResult<MeDto>, path = "/"): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <TopBar me={query} navOpen={false} onMenuToggle={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("TopBar", () => {
  it("surfaces the session, with a nav toggle", () => {
    renderTop(me({ authenticated: true, name: "alice", role: "member" }));
    const brand = screen.getByRole("link", { name: "FlowWright home" });
    expect(brand.querySelector("img")?.getAttribute("src")).toMatch(/mascot-beaver-badge.*\.svg$/);
    // The session is the avatar button; opening it reveals the account menu whose
    // Profile item links to the profile page.
    fireEvent.click(screen.getByRole("button", { name: /Account: alice/ }));
    expect(screen.getByRole("menuitem", { name: "Profile" }).getAttribute("href")).toBe("/profile");
    expect(screen.queryByRole("menuitem", { name: "Administration" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open navigation" })).toBeTruthy();
  });

  it("moves the admin entry into the account menu", () => {
    renderTop(me({ authenticated: true, name: "root", role: "admin" }));
    expect(screen.queryByRole("link", { name: "Admin" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Account: root/ }));
    const administration = screen.getByRole("menuitem", { name: "Administration" });
    expect(administration.getAttribute("href")).toBe("/admin");
    expect(administration.classList.contains("tb-acct-item--admin")).toBe(true);
  });

  it("keeps profile navigation inside the admin shell", () => {
    renderTop(me({ authenticated: true, name: "root", role: "admin" }), "/admin/workers");
    fireEvent.click(screen.getByRole("button", { name: /Account: root/ }));
    expect(screen.getByRole("menuitem", { name: "Profile" }).getAttribute("href")).toBe("/admin/profile");
  });

  it("shows the insecure-open avatar linking to settings", async () => {
    renderTop(me({ open: true, authenticated: false, role: "admin" }));
    const warn = await screen.findByRole("link", { name: /Open server/ });
    expect(warn.getAttribute("href")).toBe("/admin/settings");
  });

  it("has no open avatar when the server is secured", async () => {
    renderTop(me({ open: false, authenticated: true }));
    expect(screen.queryByRole("link", { name: /Open server/ })).toBeNull();
  });
});
