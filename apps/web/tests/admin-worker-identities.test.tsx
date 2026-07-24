import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const createWorkerIdentity = vi
  .fn()
  .mockResolvedValue({ name: "ci-linux", trustedLabels: ["linux", "docker"], token: "fw_worker_brandnew" });

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      workerIdentities: vi.fn().mockResolvedValue([
        { name: "ci-linux", trustedLabels: ["linux", "docker"], revoked: false, createdAt: 1, lastSeenAt: 2 },
        { name: "old-mac", trustedLabels: ["macos"], revoked: true, createdAt: 3, lastSeenAt: null },
      ]),
      createWorkerIdentity,
      updateWorkerIdentity: vi.fn().mockResolvedValue({ name: "ci-linux", trustedLabels: ["linux"], revoked: false, createdAt: 1, lastSeenAt: 2 }),
      deleteWorkerIdentity: vi.fn().mockResolvedValue(undefined),
      rotateWorkerIdentityToken: vi.fn().mockResolvedValue({ name: "ci-linux", trustedLabels: ["linux", "docker"], token: "fw_worker_rotated" }),
    },
  };
});

const { AdminWorkerIdentities } = await import("../src/features/settings/AdminWorkerIdentities");

function renderIdentities(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <AdminWorkerIdentities />
    </QueryClientProvider>,
  );
}

describe("AdminWorkerIdentities", () => {
  it("lists identities with their trusted labels", async () => {
    renderIdentities();
    expect(await screen.findByText("ci-linux")).toBeTruthy();
    expect(screen.getByText("old-mac")).toBeTruthy();
    // Trusted labels render as badges.
    expect(screen.getByText("docker")).toBeTruthy();
    expect(screen.getByText("macos")).toBeTruthy();
    // The revoked identity shows a revoked badge.
    expect(screen.getByText("revoked")).toBeTruthy();
  });

  it("creates an identity and reveals the enrollment token once", async () => {
    renderIdentities();
    await screen.findByText("ci-linux");
    fireEvent.change(screen.getByLabelText("New worker identity name"), { target: { value: "ci-linux" } });
    fireEvent.change(screen.getByLabelText("Trusted labels"), { target: { value: "linux, docker" } });
    fireEvent.click(screen.getByRole("button", { name: "Add identity" }));
    await waitFor(() => expect(createWorkerIdentity).toHaveBeenCalled());
    expect(createWorkerIdentity.mock.calls[0]?.[0]).toEqual({ name: "ci-linux", trustedLabels: ["linux", "docker"] });
    // The one-time enrollment token is shown.
    expect(await screen.findByText("fw_worker_brandnew")).toBeTruthy();
    expect(screen.getByText(/won’t be shown again/)).toBeTruthy();
  });
});
