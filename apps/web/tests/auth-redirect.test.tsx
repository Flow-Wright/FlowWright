import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { render, screen } from "@testing-library/react";

// A configured server that gates reads: /api/me (and every data query) is 401 for
// a signed-out session. App should send it to /login rather than show error walls.
vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  const unauthorized = (): Promise<never> => Promise.reject(new actual.ApiRequestError(401, "unauthorized"));
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn(unauthorized),
      projects: vi.fn(unauthorized),
      runs: vi.fn(unauthorized),
      queue: vi.fn(unauthorized),
      workers: vi.fn().mockResolvedValue([]),
      audit: vi.fn().mockResolvedValue([]),
      storage: vi.fn().mockResolvedValue({ artifacts: { count: 0, bytes: 0 }, cache: { entries: 0, bytes: 0 } }),
      health: vi.fn().mockResolvedValue({ status: "ok", uptimeMs: 1, schemaVersion: 3, version: "9.9.9", checks: { store: "ok" } }),
      config: vi.fn().mockResolvedValue({}),
      workspaces: vi.fn(unauthorized),
      authOptions: vi.fn().mockResolvedValue({ registration: "closed" }),
      mfaChallengePending: vi.fn().mockResolvedValue({ pending: false }),
    },
  };
});

const { App } = await import("../src/app/App");

describe("signed-out redirect on a configured server", () => {
  it("redirects a 401 /api/me session to /login", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/runs"]}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // The login form (its "Username or email" field is unique to LoginPage) proves the redirect.
    expect(await screen.findByLabelText("Username or email")).toBeTruthy();
  });
});
