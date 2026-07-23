import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { MeDto } from "@flowwright/api-contract";

const adminMe: MeDto = { authenticated: true, open: false, role: "admin", permissions: ["credential:read", "credential:write"], name: "admin" } as unknown as MeDto;
const viewerMe: MeDto = { authenticated: true, open: false, role: "member", permissions: ["credential:read"], name: "m" } as unknown as MeDto;

const CREDS = [
  { id: "cred-1", name: "npm-token", type: "secretText", scopeKind: "instance", scopeRef: null, provider: "builtin", createdAt: 1000, updatedAt: 1000, lastUsedAt: 2000 },
  { id: "cred-2", name: "deploy-ssh", type: "sshPrivateKey", scopeKind: "project", scopeRef: "p1", provider: "builtin", createdAt: 1000, updatedAt: 1000, lastUsedAt: null },
];

let meValue: MeDto = adminMe;

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn().mockImplementation(() => Promise.resolve(meValue)),
      listCredentials: vi.fn().mockResolvedValue(CREDS),
      projects: vi.fn().mockResolvedValue([{ id: "p1", name: "Billing" }]),
      workspaces: vi.fn().mockResolvedValue([]),
    },
  };
});

const { Credentials } = await import("../src/features/credentials/Credentials");

function renderCreds(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <Credentials />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Credentials page", () => {
  it("lists credentials with type and scope, and exposes write actions to an admin", async () => {
    meValue = adminMe;
    renderCreds();
    expect(await screen.findByText("npm-token")).toBeTruthy();
    expect(screen.getByText("deploy-ssh")).toBeTruthy();
    expect(screen.getAllByText("SSH private key").length).toBeGreaterThan(0);
    // Admin sees create + per-row rotate/delete.
    expect(screen.getByRole("button", { name: /New credential/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Rotate npm-token" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete npm-token" })).toBeTruthy();
  });

  it("hides write actions from a read-only member", async () => {
    meValue = viewerMe;
    renderCreds();
    await screen.findByText("npm-token");
    expect(screen.queryByRole("button", { name: /New credential/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rotate npm-token" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete npm-token" })).toBeNull();
  });
});
