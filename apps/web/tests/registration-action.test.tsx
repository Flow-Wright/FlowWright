import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LoginPage } from "../src/features/auth/LoginPage";
import { queryKeys } from "../src/shared/lib/query";
import type { AuthOptionsDto } from "@flowwright/api-contract";

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      mfaChallengePending: vi.fn().mockResolvedValue({ pending: false }),
    },
  };
});

// Seed the auth-options query so LoginPage renders synchronously without a fetch.
function renderLogin(registration: AuthOptionsDto["registration"]): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(queryKeys.authOptions, { registration } satisfies AuthOptionsDto);
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("login page registration action (doc 33)", () => {
  it("shows the create-account action only when registration is open", () => {
    renderLogin("open");
    expect(screen.getByRole("button", { name: /Create an account/i })).toBeTruthy();
  });

  it("omits the action (fails closed) when registration is closed", () => {
    renderLogin("closed");
    expect(screen.queryByRole("button", { name: /Create an account/i })).toBeNull();
  });
});
