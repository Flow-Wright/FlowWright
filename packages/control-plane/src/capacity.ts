/**
 * Worker capacity read model. Turns the raw worker inventory into
 * {@link WorkerDto}s with derived health + free slots, and explains why each
 * queued run is (or is not) claimable — so an operator can tell "waiting for a
 * gpu worker" from "compatible workers are all saturated".
 *
 * These are read-model hints computed per request from the inventory; they are
 * never persisted and never a run terminal state.
 */
import { isWorkerProtocolCompatible, type CapacityState, type WorkerDto } from "@flowwright/api-contract";
import type { WorkerRow } from "@flowwright/runtime";

/** A worker is `stale` after this long without a heartbeat (3 missed at 5s). */
export const WORKER_STALE_MS = 15_000;

/** Derive a worker's status + free slots from its row (shared by reads/metrics). */
export function deriveWorker(w: WorkerRow, now: number, configuredProxyRevision?: number | null): WorkerDto {
  const { draining, ...rest } = w;
  // An incompatible protocol  overrides health — the worker can't be trusted.
  const status: WorkerDto["status"] = !isWorkerProtocolCompatible(w.protocol)
    ? "incompatible"
    : draining
      ? "draining"
      : now - w.lastSeen <= WORKER_STALE_MS
        ? "online"
        : "stale";
  // An inheriting worker is stale when its active proxy revision is
  // behind the configured one — it needs a restart to pick up the new proxy.
  const proxyStale =
    w.proxyMode === "inherit" &&
    w.proxyRevision != null &&
    configuredProxyRevision != null &&
    w.proxyRevision !== configuredProxyRevision;
  return { ...rest, status, availableSlots: Math.max(0, w.concurrency - w.active), proxyStale };
}

export function deriveWorkers(rows: WorkerRow[], now: number, configuredProxyRevision?: number | null): WorkerDto[] {
  return rows.map((w) => deriveWorker(w, now, configuredProxyRevision));
}

/** Effective labels for ordinary routing: self-asserted ∪ server-trusted.
 * Mirrors the worker pool's claim logic so the read model agrees with the claim. */
function effectiveLabels(w: WorkerDto): string[] {
  return [...w.labels, ...w.trustedLabels];
}

/** Does this worker satisfy the run's label + capability requirements? */
function matches(run: { requiredLabels: string[]; requiredCapabilities: string[] }, w: WorkerDto): boolean {
  const labels = new Set(effectiveLabels(w));
  const caps = new Set(w.capabilities);
  return run.requiredLabels.every((l) => labels.has(l)) && run.requiredCapabilities.every((c) => caps.has(c));
}

/** Requirements (labels/capabilities) that NO worker in the fleet provides. */
function unmetRequirements(run: { requiredLabels: string[]; requiredCapabilities: string[] }, workers: WorkerDto[]): { labels: string[]; capabilities: string[] } {
  const allLabels = new Set(workers.flatMap((w) => effectiveLabels(w)));
  const allCaps = new Set(workers.flatMap((w) => w.capabilities));
  return {
    labels: run.requiredLabels.filter((l) => !allLabels.has(l)),
    capabilities: run.requiredCapabilities.filter((c) => !allCaps.has(c)),
  };
}

export interface RunCapacity {
  state: CapacityState;
  explanation: string;
}

/**
 * Classify a queued run against the worker inventory. Priority:
 * ready > waiting_capacity > blocked_no_worker > blocked_draining > blocked_incompatible.
 */
export function classifyRunCapacity(run: { requiredLabels: string[]; requiredCapabilities: string[] }, workers: WorkerDto[]): RunCapacity {
  const matching = workers.filter((w) => matches(run, w));
  if (matching.length === 0) {
    const unmet = unmetRequirements(run, workers);
    const parts: string[] = [];
    if (unmet.labels.length > 0) parts.push(`labels: ${unmet.labels.join(", ")}`);
    if (unmet.capabilities.length > 0) parts.push(`capabilities: ${unmet.capabilities.join(", ")}`);
    return {
      state: "blocked_no_worker",
      explanation: parts.length > 0 ? `no worker provides ${parts.join(" and ")}` : "no compatible worker is online",
    };
  }
  const online = matching.filter((w) => w.status === "online");
  if (online.some((w) => w.availableSlots > 0)) return { state: "ready", explanation: "" };
  if (online.length > 0) return { state: "waiting_capacity", explanation: "compatible workers are saturated" };
  if (matching.some((w) => w.status === "draining")) return { state: "blocked_draining", explanation: "compatible workers are draining" };
  return { state: "blocked_incompatible", explanation: "compatible workers are stale or protocol-incompatible" };
}

const EMPTY_CAPACITY: Record<CapacityState, number> = {
  ready: 0,
  waiting_capacity: 0,
  blocked_no_worker: 0,
  blocked_draining: 0,
  blocked_incompatible: 0,
};

/** Count queued runs by capacity state (queue/metrics read model). */
export function summarizeQueueCapacity(
  queued: Array<{ requiredLabels: string[]; requiredCapabilities: string[] }>,
  workers: WorkerDto[],
): Record<CapacityState, number> {
  const out = { ...EMPTY_CAPACITY };
  for (const run of queued) out[classifyRunCapacity(run, workers).state]++;
  return out;
}
