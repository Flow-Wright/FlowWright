import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { RunSummaryDto, WorkerDto } from "@flowwright/api-contract";
import { ConfirmProvider } from "../src/shared/ui/ConfirmDialog";

const apiMocks = vi.hoisted(() => ({
  worker: vi.fn(),
  drainWorker: vi.fn(),
  removeWorker: vi.fn(),
}));

vi.mock("../src/shared/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      worker: apiMocks.worker,
      drainWorker: apiMocks.drainWorker,
      removeWorker: apiMocks.removeWorker,
    },
  };
});

const { WorkerDetailPage } = await import("../src/features/workers/WorkerDetailPage");

const now = Date.now();
const worker: WorkerDto = {
  id: "runner-01", host: "ci-runner-01", pid: 4821, concurrency: 4, active: 2,
  labels: ["linux"], capabilities: ["docker"], availableSlots: 2,
  version: "0.9.2", protocol: 1, startedAt: now - 60_000, lastSeen: now - 8_000,
  status: "online", identity: "ci", trusted: true, trustedLabels: ["production"],
};
const run: RunSummaryDto = {
  id: "run-01", pipeline: "release", status: "success", startedAt: now - 30_000,
  finishedAt: now - 25_000, durationMs: 5_000, exitCode: 0, gitBranch: "main",
  gitSha: "abc123", projectId: null, runNumber: null, workspaceId: null, triggeredBy: "cli",
  workerId: worker.id, requiredLabels: [], requiredCapabilities: [], priority: 0,
};

function renderDetail(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[`/admin/workers/${worker.id}`]}>
        <ConfirmProvider>
          <Routes>
            <Route path="/admin/workers/:workerId" element={<WorkerDetailPage />} />
            <Route path="/admin/workers" element={<div>Worker inventory</div>} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Worker detail page", () => {
  beforeEach(() => {
    apiMocks.worker.mockReset().mockResolvedValue({ worker, runs: [run] });
    apiMocks.drainWorker.mockReset().mockResolvedValue(undefined);
    apiMocks.removeWorker.mockReset().mockResolvedValue(undefined);
  });

  it("renders live details, routing, load, and recent runs", async () => {
    expect.assertions(15);
    renderDetail();

    expect(await screen.findByRole("heading", { name: worker.host })).toBeTruthy();
    expect(screen.getByText("online", { selector: ".workers-status" })).toBeTruthy();
    expect(screen.getAllByText(worker.version).length).toBeGreaterThan(0);
    expect(screen.getAllByText("ci").length).toBeGreaterThan(0);
    expect(screen.getAllByText("production").length).toBeGreaterThan(0);
    expect(screen.getAllByText("linux").length).toBeGreaterThan(0);
    expect(screen.getAllByText("docker").length).toBeGreaterThan(0);
    expect(screen.getAllByText("yes").length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText("Load: 2 of 4").length).toBeGreaterThan(0);
    expect(document.querySelectorAll('.wd-load-track [data-progress-value="50"]').length).toBeGreaterThan(0);
    expect(screen.getByText("release")).toBeTruthy();
    expect(screen.getByText("success")).toBeTruthy();
    expect(screen.getByRole("link", { name: /success release main/ }).getAttribute("href")).toBe("/runs/run-01");
    expect(screen.getByText("Heartbeat")).toBeTruthy();
    expect(screen.getByText("Healthy").getAttribute("title")).toBeTruthy();
  });

  it("requires confirmation before draining and supports cancellation", async () => {
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Drain" }));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Drain worker?" })).toBeTruthy();
    expect(apiMocks.drainWorker).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiMocks.drainWorker).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Drain" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Drain" }));
    await waitFor(() => expect(apiMocks.drainWorker).toHaveBeenCalledWith(worker.id, true));
  });

  it("requires confirmation before resuming a draining worker", async () => {
    apiMocks.worker.mockResolvedValue({ worker: { ...worker, status: "draining" }, runs: [] });
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Resume worker?" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(apiMocks.drainWorker).toHaveBeenCalledWith(worker.id, false));
  });

  it("confirms stale-worker removal and returns to inventory", async () => {
    apiMocks.worker.mockResolvedValue({ worker: { ...worker, status: "stale" }, runs: [] });
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    expect(apiMocks.removeWorker).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(apiMocks.removeWorker.mock.calls[0]?.[0]).toBe(worker.id));
    expect(await screen.findByText("Worker inventory")).toBeTruthy();
  });

  it("renders a loading state", () => {
    apiMocks.worker.mockReturnValueOnce(new Promise(() => {}));
    renderDetail();
    expect(screen.getByText("Loading worker…")).toBeTruthy();
  });

  it("renders an error state", async () => {
    apiMocks.worker.mockRejectedValueOnce(new Error("offline"));
    renderDetail();
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load the worker.");
  });
});
