import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { WorkerDto } from "@flowwright/api-contract";
import { ConfirmProvider } from "../src/shared/ui/ConfirmDialog";

const apiMocks = vi.hoisted(() => ({
  workers: vi.fn(),
  drainWorker: vi.fn(),
  removeWorker: vi.fn(),
  health: vi.fn(),
}));

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      workers: apiMocks.workers,
      drainWorker: apiMocks.drainWorker,
      removeWorker: apiMocks.removeWorker,
      health: apiMocks.health,
    },
  };
});

const { WorkersPage } = await import("../src/features/workers/WorkersPage");
const { formatWorkerHeartbeat } = await import("../src/features/workers/WorkerHeartbeat");

const now = Date.now();
const workers: WorkerDto[] = [
  {
    id: "runner-01", host: "ci-runner-01", pid: 4821, concurrency: 4, active: 2,
    labels: ["linux"], capabilities: ["docker"], availableSlots: 2,
    version: "0.9.2", protocol: 1, startedAt: now - 60_000, lastSeen: now - 8_000,
    status: "online", identity: "ci", trusted: true, trustedLabels: [],
  },
  {
    id: "runner-02", host: "ci-runner-02", pid: 4822, concurrency: 4, active: 0,
    labels: ["linux"], capabilities: ["docker"], availableSlots: 4,
    version: "0.9.2", protocol: 1, startedAt: now - 60_000, lastSeen: now - 3_000,
    status: "online", identity: "ci", trusted: true, trustedLabels: [],
  },
  {
    id: "gpu-03", host: "gpu-box-03", pid: 1190, concurrency: 2, active: 1,
    labels: ["gpu"], capabilities: ["cuda"], availableSlots: 1,
    version: "0.9.2", protocol: 1, startedAt: now - 60_000, lastSeen: now - 12_000,
    status: "draining", identity: "gpu", trusted: true, trustedLabels: [],
  },
  {
    id: "mac-04", host: "mac-mini-04", pid: 882, concurrency: 2, active: 0,
    labels: ["darwin"], capabilities: ["arm64"], availableSlots: 2,
    version: "0.9.0", protocol: 1, startedAt: now - 600_000, lastSeen: now - 360_000,
    status: "stale", identity: null, trusted: false, trustedLabels: [],
  },
];

function renderWorkers(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ConfirmProvider><WorkersPage /></ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Workers page", () => {
  beforeEach(() => {
    apiMocks.workers.mockReset().mockResolvedValue(workers);
    apiMocks.drainWorker.mockReset().mockResolvedValue(undefined);
    apiMocks.removeWorker.mockReset().mockResolvedValue(undefined);
    apiMocks.health.mockReset().mockResolvedValue({ status: "ok", uptimeMs: 1, schemaVersion: 42, serverProtocol: 1, checks: { store: "ok" } });
  });

  it("keeps fresh heartbeats stable and formats stale heartbeats compactly", () => {
    const lastSeen = 1_000_000;
    expect(formatWorkerHeartbeat(lastSeen, "Healthy", lastSeen)).toBe("Healthy");
    expect(formatWorkerHeartbeat(lastSeen, "Healthy", lastSeen + 14_999)).toBe("Healthy");
    expect(formatWorkerHeartbeat(lastSeen, "Healthy", lastSeen + 23_000)).toBe("23s ago");
    expect(formatWorkerHeartbeat(lastSeen, "Healthy", lastSeen + 120_000)).toBe("2m ago");
  });

  it("renders the live fleet summary, worker metadata, and canonical detail links", async () => {
    renderWorkers();
    expect(await screen.findByRole("heading", { name: "Workers" })).toBeTruthy();

    const summary = await screen.findByLabelText("Worker fleet summary");
    expect(summary.querySelector(".workers-stat--online")?.textContent).toContain("3/ 4");
    expect(summary.querySelector(".workers-stat--active")?.textContent).toContain("3");
    expect(summary.querySelector(".workers-stat--capacity")?.textContent).toContain("3/ 12");
    expect(summary.querySelector(".workers-stat--stale")?.textContent).toContain("1");
    expect(document.querySelector('.workers-load-track [data-progress-value="50"]')).toBeTruthy();

    const runner = screen.getAllByRole("link", { name: "ci-runner-01" })[0];
    expect(runner?.getAttribute("href")).toBe("/admin/workers/runner-01");
    expect(screen.getAllByText("trusted").length).toBeGreaterThan(0);
    expect(screen.getAllByText("docker").length).toBeGreaterThan(0);
    expect(screen.getAllByText("draining").length).toBeGreaterThan(0);
    expect(screen.getAllByText("stale", { selector: ".workers-status" }).length).toBeGreaterThan(0);
    expect(screen.getByRole("columnheader", { name: "Heartbeat" })).toBeTruthy();
    expect(screen.getAllByText("Healthy")).toHaveLength(3);
    expect(screen.getByText(/\d+m ago/)).toBeTruthy();
    expect(screen.getAllByText("Healthy")[0]?.getAttribute("title")).toBeTruthy();
  });

  it("requires confirmation before draining and resuming workers", async () => {
    renderWorkers();
    fireEvent.click((await screen.findAllByRole("button", { name: "Drain" }))[0]!);
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Drain worker?" })).toBeTruthy();
    expect(apiMocks.drainWorker).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Drain" }));
    await waitFor(() => expect(apiMocks.drainWorker).toHaveBeenCalledWith("runner-01", true));

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Resume worker?" })).toBeTruthy();
    expect(apiMocks.drainWorker).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(apiMocks.drainWorker).toHaveBeenCalledWith("gpu-03", false));
  });

  it("does not change drain state when confirmation is cancelled", async () => {
    renderWorkers();
    fireEvent.click((await screen.findAllByRole("button", { name: "Drain" }))[0]!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMocks.drainWorker).not.toHaveBeenCalled();
  });

  it("requires confirmation before removing a stale worker", async () => {
    renderWorkers();
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    expect(apiMocks.removeWorker).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(apiMocks.removeWorker.mock.calls[0]?.[0]).toBe("mac-04"));
  });

  it("renders a loading state", () => {
    apiMocks.workers.mockReturnValueOnce(new Promise(() => {}));
    renderWorkers();
    expect(screen.getByText("Loading workers…")).toBeTruthy();
  });

  it("renders an empty state", async () => {
    apiMocks.workers.mockReset().mockResolvedValue([]);
    renderWorkers();
    expect(await screen.findByText("No workers online")).toBeTruthy();
  });

  it("renders an error state", async () => {
    apiMocks.workers.mockReset().mockRejectedValue(new Error("offline"));
    renderWorkers();
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load the worker inventory.");
  });
});
