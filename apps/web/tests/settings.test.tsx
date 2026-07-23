import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { render, screen } from "@testing-library/react";

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ authenticated: false, open: true, role: "admin", permissions: ["users:admin"] }),
      health: vi.fn().mockResolvedValue({ status: "ok", uptimeMs: 5000, schemaVersion: 3, version: "9.9.9", checks: { store: "ok" } }),
      config: vi.fn().mockResolvedValue({
        auth: { mode: "disabled", configured: false, open: true, users: 0 },
        security: { webhookConfigured: false, secretKeyConfigured: true, rateLimitConfigured: false },
        runtime: { workersMode: "in-process", concurrency: 2, workerProtocol: 1, logLevel: "info" },
        retention: { artifactQuotaBytes: 1000, gcAvailable: true },
      }),
      storage: vi.fn().mockResolvedValue({ artifacts: { count: 3, bytes: 4096 }, cache: { entries: 0, bytes: 0 } }),
      workers: vi.fn().mockResolvedValue([{ id: "w1", host: "h", status: "online", active: 0, concurrency: 2, labels: [], version: "v", protocol: 1, startedAt: 1, lastSeen: 2 }]),
      users: vi.fn().mockResolvedValue([]),
      outboundProxy: vi.fn().mockResolvedValue({ enabled: false, url: null, username: null, noProxy: [], hasPassword: false }),
      smtpConfig: vi.fn().mockResolvedValue({ enabled: false, host: null, port: 587, tls: "starttls", username: null, hasPassword: false, from: null, replyTo: null, externalBaseUrl: null, timeoutMs: 15000, maxAttempts: 8, rateLimits: null, source: "default", configuredRevision: null, activeRevision: null }),
    },
  };
});

const { SettingsIndex } = await import("../src/features/settings/SettingsIndex");

function renderAt(node: JSX.Element): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function renderSettingsAt(path: string): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings" element={<SettingsIndex />} />
          <Route path="/settings/:section" element={<SettingsIndex />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Settings index", () => {
  it("shows a card linking to each settings area", async () => {
    renderAt(<SettingsIndex />);
    const links: Array<[RegExp, string]> = [
      [/Server/, "/admin/settings/server"],
      [/Security/, "/admin/settings/security"],
      [/Storage/, "/admin/settings/storage"],
      [/Workers/, "/admin/settings/workers"],
      [/Appearance/, "/admin/settings/appearance"], // Users moved to the standalone /admin/users page
    ];
    for (const [name, href] of links) {
      expect((await screen.findByRole("link", { name })).getAttribute("href")).toBe(href);
    }
  });

  it("prominently warns when the server is open (insecure)", async () => {
    renderAt(<SettingsIndex />);
    const warn = await screen.findByRole("alert");
    expect(warn.textContent).toContain("insecure open server");
    expect(warn.textContent).toContain("FW_AUTH=disabled");
  });
});

describe("Settings sections (inline)", () => {
  it("renders the selected section inline below the glance cards", async () => {
    renderSettingsAt("/settings/server");
    expect(await screen.findByText("9.9.9")).toBeTruthy(); // server facts from /api/health
    // The glance cards stay visible as the section selector.
    expect(screen.getByRole("link", { name: /Server/ }).getAttribute("href")).toBe("/admin/settings/server");
  });
});
