/**
 * Admin source-control providers page (multiple app configurations): the list shows one card
 * per configured app (with its per-config callback/webhook URLs), and adding an app
 * goes through the button+modal flow → POST create with the entered fields (secrets
 * included).
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const createSourceControlProvider = vi.fn().mockResolvedValue({ id: "gh1", provider: "github", label: "Acme", displayName: "GitHub", configured: true, enabled: true, appId: "999", appSlug: "acme-ci", clientId: null, baseUrl: null, hasSecret: true, callbackUrl: "https://fw.test/api/providers/github/gh1/callback", webhookUrl: "https://fw.test/api/providers/github/gh1/webhook", updatedAt: 1 });
const testSourceControlProvider = vi.fn().mockResolvedValue({ ok: true, detail: "authenticated as fw" });
const sourceControlProviders = vi.fn();

const CONFIGURED = [
  { id: "github", provider: "github", label: "Primary", displayName: "GitHub", configured: true, enabled: true, appId: "123", appSlug: "fw-ci", clientId: null, baseUrl: null, hasSecret: true, callbackUrl: "https://fw.test/api/providers/github/callback", webhookUrl: "https://fw.test/api/providers/github/webhook", updatedAt: 1 },
];

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockResolvedValue({ open: false, role: "admin", name: "alice", permissions: ["settings:admin", "users:admin"] }),
      sourceControlProviders,
      createSourceControlProvider,
      updateSourceControlProvider: vi.fn().mockResolvedValue(CONFIGURED[0]),
      deleteSourceControlProvider: vi.fn().mockResolvedValue(undefined),
      testSourceControlProvider,
    },
  };
});

const { SourceControlProviders } = await import("../src/features/settings/SourceControlProviders");
const { ConfirmProvider } = await import("../src/shared/ui/ConfirmDialog");

function renderPage(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <MemoryRouter>
          <SourceControlProviders />
        </MemoryRouter>
      </ConfirmProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  createSourceControlProvider.mockClear();
  testSourceControlProvider.mockClear();
  sourceControlProviders.mockReset();
});

describe("SourceControlProviders (admin, multiple app configurations)", () => {
  it("renders a card per configured app with its label and per-config URLs on edit", async () => {
    sourceControlProviders.mockResolvedValue(CONFIGURED);
    renderPage();
    // Card header shows the admin label and the provider display-name badge.
    expect(await screen.findByText("Primary")).toBeTruthy();
    expect(screen.getByText("GitHub")).toBeTruthy();
    // Expand to reveal the per-config URLs the admin pastes into the provider.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getAllByText("https://fw.test/api/providers/github/webhook").length).toBeGreaterThan(0);
  });

  it("shows Test connection for a configured GitHub app and calls the endpoint", async () => {
    sourceControlProviders.mockResolvedValue(CONFIGURED);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(testSourceControlProvider).toHaveBeenCalledWith("github"));
  });

  it("hides Test connection for GitLab (OAuth can't self-verify)", async () => {
    sourceControlProviders.mockResolvedValue([{ ...CONFIGURED[0], id: "gitlab", provider: "gitlab", label: "GL", displayName: "GitLab" }]);
    renderPage();
    await screen.findByText("GL");
    expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();
  });

  it("adds a GitHub app via the button+modal flow, POSTing the entered fields and secrets", async () => {
    sourceControlProviders.mockResolvedValue([]);
    renderPage();
    // Empty list → open the add modal, pick GitHub, fill the form, submit.
    fireEvent.click(await screen.findByRole("button", { name: /Add app/ }));
    fireEvent.click(screen.getByRole("button", { name: /^GitHub Register/ }));
    fireEvent.change(screen.getByPlaceholderText("123456"), { target: { value: "999" } });
    fireEvent.change(screen.getByPlaceholderText("flowwright-ci"), { target: { value: "acme-ci" } });
    fireEvent.change(screen.getByPlaceholderText(/BEGIN RSA/), { target: { value: "-----KEY-----" } });
    fireEvent.change(screen.getByPlaceholderText("a strong random string"), { target: { value: "whsec" } });
    fireEvent.click(screen.getByRole("button", { name: "Save GitHub App" }));
    await waitFor(() => expect(createSourceControlProvider).toHaveBeenCalled());
    expect(createSourceControlProvider.mock.calls[0]?.[0]).toMatchObject({ provider: "github", appId: "999", appSlug: "acme-ci", privateKey: "-----KEY-----", webhookSecret: "whsec" });
  });
});
