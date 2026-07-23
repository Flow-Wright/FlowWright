/**
 * Health resolution as a framework-independent application service. The
 * contract and the store reachability probe that decides 200 vs 503 live here,
 * outside the Nest HTTP boundary.
 */
import { LATEST_SCHEMA_VERSION } from "@flowwright/runtime";
import { WORKER_PROTOCOL_VERSION, type HealthDto } from "@flowwright/api-contract";

/** Just enough of the store to probe reachability without importing RunStore. */
export interface HealthProbe {
  latestRunId(): unknown;
}

export interface HealthInfo {
  /** When the host process started (for `uptimeMs`). */
  startedAt: number;
  /** Server build version, surfaced when known. */
  version?: string;
}

/** Resolve the health DTO and the HTTP status it should be served with. */
export function resolveHealth(store: HealthProbe, info: HealthInfo): { status: number; body: HealthDto } {
  let storeOk = true;
  try {
    store.latestRunId(); // cheap reachability probe
  } catch {
    storeOk = false;
  }
  const body: HealthDto = {
    status: storeOk ? "ok" : "degraded",
    uptimeMs: Date.now() - info.startedAt,
    schemaVersion: LATEST_SCHEMA_VERSION,
    serverProtocol: WORKER_PROTOCOL_VERSION,
    ...(info.version !== undefined ? { version: info.version } : {}),
    checks: { store: storeOk ? "ok" : "error" },
  };
  return { status: storeOk ? 200 : 503, body };
}
