/**
 * In-process runtime metrics registry. A single mutable object that
 * hot paths cheaply increment and {@link collectMetrics} reads. It captures the
 * counters  calls for that aren't derivable from the queue/worker
 * inventory on demand: claim latency/failures, event-append rate, DB write
 * latency/busy counts, and live SSE connections.
 *
 * Scope caveat: claim/event/DB-write counters reflect *in-process* execution —
 * single-host deployments, where the worker loop runs in the
 * server process. In a delegated-worker deployment those operations happen
 * worker-side and won't appear on the server's `/api/metrics`. SSE connection
 * count and (pull-based) worker heartbeat age are always server-side correct.
 */
import type { RunStore } from "@flowwright/runtime";

/** Aggregate timing for one class of operation. Exposed as Prometheus
 * summary-style `_count`/`_sum` so a scraper can derive rate and average. */
export interface OpSummary {
  /** Successful + failed invocations that ran (excludes "nothing to claim"). */
  count: number;
  /** Invocations that threw. */
  failures: number;
  /** Failures classified as a SQLite busy/locked contention error. */
  busy: number;
  /** Total wall time across `count` invocations, milliseconds. */
  durationMsSum: number;
}

const blank = (): OpSummary => ({ count: 0, failures: 0, busy: 0, durationMsSum: 0 });

/** A plain-data snapshot of the registry for the metrics DTO. */
export interface RuntimeMetrics {
  claim: { count: number; failures: number; busy: number; durationMsSum: number };
  events: { appended: number };
  db: { writes: number; busy: number; durationMsSum: number };
  sse: { connections: number };
  /** Outbound platform egress, by route and result. Bounded labels only.
   * Counts the proxy-aware fetch path (source control, Vault); the S3 SDK and Git
   * checkout are not instrumented here. */
  outbound: {
    proxy: { ok: number; error: number };
    direct: { ok: number; error: number };
    failures: Record<string, number>;
  };
  /** Self-service registration attempts by outcome. Bounded labels only —
   * never username/email/IP. */
  registration: Record<RegistrationOutcome, number>;
}

/** Bounded outcome labels for the registration attempts counter. */
export type RegistrationOutcome = "created" | "closed" | "invalid" | "conflict" | "limited" | "error";
const REGISTRATION_OUTCOMES: readonly RegistrationOutcome[] = ["created", "closed", "invalid", "conflict", "limited", "error"];
const blankRegistration = (): Record<RegistrationOutcome, number> => Object.fromEntries(REGISTRATION_OUTCOMES.map((o) => [o, 0])) as Record<RegistrationOutcome, number>;

/** True for store contention errors — SQLite busy/locked, or PostgreSQL
 * deadlock/serialization/lock-timeout (so `db_busy_total` is backend-agnostic). */
export function isBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|database is locked|database table is locked|SQLITE_LOCKED|deadlock detected|could not serialize|lock timeout|lock_timeout|LockNotAvailable/i.test(msg);
}

export class MetricsRegistry {
  private readonly claimStat = blank();
  /** Aggregate over every instrumented write (claim, append, heartbeat, …). */
  private readonly dbStat = blank();
  private eventAppends = 0;
  private sseConnections = 0;
  private readonly outbound = { proxy: { ok: 0, error: 0 }, direct: { ok: 0, error: 0 }, failures: {} as Record<string, number> };
  private readonly registration = blankRegistration();

  /** Record one `claimNextRun`. `claimed` distinguishes a real claim/empty poll
   * (both succeed) from a throw; busy is set when the throw was contention. */
  recordClaim(durationMs: number, outcome: "claimed" | "empty" | "error", busy = false): void {
    this.claimStat.count++;
    this.claimStat.durationMsSum += durationMs;
    if (outcome === "error") {
      this.claimStat.failures++;
      if (busy) this.claimStat.busy++;
    }
  }

  /** Record one instrumented DB write (any mutating store method). */
  recordWrite(durationMs: number, failed: boolean, busy = false): void {
    this.dbStat.count++;
    this.dbStat.durationMsSum += durationMs;
    if (failed) this.dbStat.failures++;
    if (busy) this.dbStat.busy++;
  }

  recordEventAppend(): void {
    this.eventAppends++;
  }

  /** Record one outbound request. `route` maps a bypass to `direct`;
   * `category` (bounded) is only kept for failures. */
  recordOutbound(route: "proxy" | "direct", ok: boolean, category?: string | null): void {
    this.outbound[route][ok ? "ok" : "error"]++;
    if (!ok && category != null && category !== "") {
      this.outbound.failures[category] = (this.outbound.failures[category] ?? 0) + 1;
    }
  }

  /** Record one self-service registration attempt by its outcome. */
  recordRegistration(outcome: RegistrationOutcome): void {
    this.registration[outcome]++;
  }

  sseOpen(): void {
    this.sseConnections++;
  }

  sseClose(): void {
    this.sseConnections = Math.max(0, this.sseConnections - 1);
  }

  get sseCount(): number {
    return this.sseConnections;
  }

  snapshot(): RuntimeMetrics {
    return {
      claim: { count: this.claimStat.count, failures: this.claimStat.failures, busy: this.claimStat.busy, durationMsSum: this.claimStat.durationMsSum },
      events: { appended: this.eventAppends },
      db: { writes: this.dbStat.count, busy: this.dbStat.busy, durationMsSum: this.dbStat.durationMsSum },
      sse: { connections: this.sseConnections },
      outbound: {
        proxy: { ...this.outbound.proxy },
        direct: { ...this.outbound.direct },
        failures: { ...this.outbound.failures },
      },
      registration: { ...this.registration },
    };
  }
}

/**
 * Wrap a store's high-frequency write paths to feed a {@link MetricsRegistry}:
 * `claimNextRun` (claim latency/failures + a DB write), `appendRunEvent`
 * (event-append rate + a DB write), and `heartbeatWorker` (a DB write). Reads
 * and low-frequency writes pass through untouched — the goal is to see DB
 * pressure on the hot paths, not to time every method. The closures don't use
 * `this`, so a shallow override is safe.
 */
export function instrumentStoreWrites(store: RunStore, reg: MetricsRegistry): RunStore {
  const claimNextRun: RunStore["claimNextRun"] = async (args) => {
    const t = performance.now();
    try {
      const r = await store.claimNextRun(args);
      const ms = performance.now() - t;
      reg.recordClaim(ms, r === null ? "empty" : "claimed");
      reg.recordWrite(ms, false);
      return r;
    } catch (err) {
      const ms = performance.now() - t;
      const busy = isBusyError(err);
      reg.recordClaim(ms, "error", busy);
      reg.recordWrite(ms, true, busy);
      throw err;
    }
  };
  const appendRunEvent: RunStore["appendRunEvent"] = async (e) => {
    const t = performance.now();
    try {
      await store.appendRunEvent(e);
      reg.recordEventAppend();
      reg.recordWrite(performance.now() - t, false);
    } catch (err) {
      reg.recordWrite(performance.now() - t, true, isBusyError(err));
      throw err;
    }
  };
  const heartbeatWorker: RunStore["heartbeatWorker"] = async (id, p) => {
    const t = performance.now();
    try {
      await store.heartbeatWorker(id, p);
      reg.recordWrite(performance.now() - t, false);
    } catch (err) {
      reg.recordWrite(performance.now() - t, true, isBusyError(err));
      throw err;
    }
  };
  return { ...store, claimNextRun, appendRunEvent, heartbeatWorker };
}
