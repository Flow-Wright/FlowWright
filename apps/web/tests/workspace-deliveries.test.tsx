import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const retryDelivery = vi.fn().mockResolvedValue({});
const replayDelivery = vi.fn().mockResolvedValue({});

const DELIVERIES = [
  { id: "d1", installationId: "inst-1", provider: "github", providerDeliveryId: "pd-1", eventType: "push", signatureValid: true, status: "processed", receivedAt: 1, processedAt: 2, attemptCount: 1, lastError: null },
  { id: "d2", installationId: "inst-1", provider: "github", providerDeliveryId: "pd-2", eventType: "pull_request", signatureValid: true, status: "failed", receivedAt: 3, processedAt: 4, attemptCount: 2, lastError: "boom" },
];

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: { ...actual.api, workspaceDeliveries: vi.fn().mockResolvedValue(DELIVERIES), retryDelivery, replayDelivery },
  };
});

const { WorkspaceDeliveries } = await import("../src/features/integrations/WorkspaceDeliveries");

function renderCmp(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <WorkspaceDeliveries workspaceId="ws-a" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("WorkspaceDeliveries", () => {
  it("lists deliveries and retries a failed one", async () => {
    renderCmp();
    expect(await screen.findByText("push")).toBeTruthy();
    expect(screen.getByText("pull_request")).toBeTruthy();
    expect(screen.getByText("boom")).toBeTruthy();
    // Only the failed delivery offers a retry.
    const retryButtons = screen.getAllByRole("button", { name: "Retry" });
    expect(retryButtons).toHaveLength(1);
    fireEvent.click(retryButtons[0]!);
    await waitFor(() => expect(retryDelivery).toHaveBeenCalledWith("ws-a", "d2"));
  });

  it("replays any delivery and shows a failure summary", async () => {
    renderCmp();
    await screen.findByText("push");
    expect(screen.getByText("1 failed")).toBeTruthy();
    // Every delivery offers Replay (not just failed ones).
    const replayButtons = screen.getAllByRole("button", { name: "Replay" });
    expect(replayButtons.length).toBe(2);
    fireEvent.click(replayButtons[0]!);
    await waitFor(() => expect(replayDelivery).toHaveBeenCalledWith("ws-a", "d1"));
  });
});
