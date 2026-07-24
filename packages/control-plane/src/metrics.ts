/**
 * Queue and worker metrics (CP-0012). Collected from the live queue stats and
 * the worker inventory (reusing the same online/stale/draining derivation the
 * workers API uses), and renderable either as JSON or Prometheus text.
 */
import type { CapacityState, MetricsDto, WorkerDto } from "@flowwright/api-contract";
import type { RuntimeMetrics } from "./metrics-registry.js";

/** A resolved queue stats snapshot (the queue's `stats` is async —
 * so the caller awaits it and passes the values in). */
export interface QueueStatsSnapshot {
  queued: number;
  running: number;
  concurrency: number;
}

/** Extra inputs for runtime metrics: in-process counters and the
 * clock used to derive worker heartbeat age. */
export interface MetricsExtras {
  runtime?: RuntimeMetrics;
  /** Notification delivery counts by state (from the store), when email is enabled. */
  notificationDeliveries?: Record<string, number>;
  digestBacklog?: number;
  notificationEventsUnprocessed?: number;
  notificationEventsOldestAgeMs?: number | null;
  emailCircuitOpen?: boolean;
  /** Clock for heartbeat age (`now - lastSeen`); defaults to wall time. */
  nowMs?: number;
}

/** Build the metrics snapshot from queue stats and the status-derived workers. */
export function collectMetrics(
  workers: WorkerDto[],
  queue?: QueueStatsSnapshot,
  byCapacityState?: Record<CapacityState, number>,
  extras?: MetricsExtras,
): MetricsDto {
  const q = queue ?? { queued: 0, running: 0, concurrency: 0 };
  const count = (status: WorkerDto["status"]): number => workers.filter((w) => w.status === status).length;
  // Aggregate slots over claimable workers (stale/incompatible can't claim).
  const live = workers.filter((w) => w.status === "online" || w.status === "draining");
  const slots = {
    total: live.reduce((n, w) => n + w.concurrency, 0),
    active: live.reduce((n, w) => n + w.active, 0),
    available: live.reduce((n, w) => n + w.availableSlots, 0),
  };
  // Oldest heartbeat: the largest `now - lastSeen` across the fleet (0 if empty).
  const nowMs = extras?.nowMs ?? Date.now();
  const heartbeatAgeMaxMs = workers.reduce((max, w) => Math.max(max, nowMs - w.lastSeen), 0);
  return {
    queue: { queued: q.queued, running: q.running, concurrency: q.concurrency, ...(byCapacityState !== undefined ? { byCapacityState } : {}) },
    workers: {
      total: workers.length,
      online: count("online"),
      stale: count("stale"),
      draining: count("draining"),
      incompatible: count("incompatible"),
      slots,
      heartbeatAgeMaxMs,
    },
    ...(extras?.runtime !== undefined ? { runtime: extras.runtime } : {}),
    ...(extras?.notificationDeliveries !== undefined ? { notificationDeliveries: extras.notificationDeliveries } : {}),
    ...(extras?.digestBacklog !== undefined ? { digestBacklog: extras.digestBacklog } : {}),
    ...(extras?.notificationEventsUnprocessed !== undefined ? { notificationEventsUnprocessed: extras.notificationEventsUnprocessed } : {}),
    ...(extras?.notificationEventsOldestAgeMs !== undefined ? { notificationEventsOldestAgeMs: extras.notificationEventsOldestAgeMs } : {}),
    ...(extras?.emailCircuitOpen !== undefined ? { emailCircuitOpen: extras.emailCircuitOpen ? 1 : 0 } : {}),
  };
}

/** Render a metrics snapshot as Prometheus text exposition format. */
export function renderPrometheus(m: MetricsDto): string {
  const lines = [
    "# HELP flowwright_queue_depth Runs currently queued.",
    "# TYPE flowwright_queue_depth gauge",
    `flowwright_queue_depth ${m.queue.queued}`,
    "# HELP flowwright_queue_running Runs currently running.",
    "# TYPE flowwright_queue_running gauge",
    `flowwright_queue_running ${m.queue.running}`,
    "# HELP flowwright_queue_concurrency Configured queue concurrency.",
    "# TYPE flowwright_queue_concurrency gauge",
    `flowwright_queue_concurrency ${m.queue.concurrency}`,
    "# HELP flowwright_workers Registered workers by status.",
    "# TYPE flowwright_workers gauge",
    `flowwright_workers{status="online"} ${m.workers.online}`,
    `flowwright_workers{status="stale"} ${m.workers.stale}`,
    `flowwright_workers{status="draining"} ${m.workers.draining}`,
    `flowwright_workers{status="incompatible"} ${m.workers.incompatible}`,
    `flowwright_workers_total ${m.workers.total}`,
  ];
  if (m.workers.slots !== undefined) {
    lines.push(
      "# HELP flowwright_worker_slots Execution slots across claimable workers.",
      "# TYPE flowwright_worker_slots gauge",
      `flowwright_worker_slots{state="total"} ${m.workers.slots.total}`,
      `flowwright_worker_slots{state="active"} ${m.workers.slots.active}`,
      `flowwright_worker_slots{state="available"} ${m.workers.slots.available}`,
    );
  }
  if (m.queue.byCapacityState !== undefined) {
    lines.push(
      "# HELP flowwright_queued_runs Queued runs by capacity state.",
      "# TYPE flowwright_queued_runs gauge",
      ...Object.entries(m.queue.byCapacityState).map(([state, n]) => `flowwright_queued_runs{state="${state}"} ${n}`),
    );
  }
  if (m.workers.heartbeatAgeMaxMs !== undefined) {
    lines.push(
      "# HELP flowwright_worker_heartbeat_age_ms Age of the oldest worker heartbeat.",
      "# TYPE flowwright_worker_heartbeat_age_ms gauge",
      `flowwright_worker_heartbeat_age_ms ${m.workers.heartbeatAgeMaxMs}`,
    );
  }
  if (m.runtime !== undefined) {
    const r = m.runtime;
    lines.push(
      "# HELP flowwright_claim_duration_ms Total time spent in claimNextRun.",
      "# TYPE flowwright_claim_duration_ms summary",
      `flowwright_claim_duration_ms_sum ${r.claim.durationMsSum}`,
      `flowwright_claim_duration_ms_count ${r.claim.count}`,
      "# HELP flowwright_claim_failures_total claimNextRun calls that threw.",
      "# TYPE flowwright_claim_failures_total counter",
      `flowwright_claim_failures_total ${r.claim.failures}`,
      "# HELP flowwright_event_appends_total Run events appended.",
      "# TYPE flowwright_event_appends_total counter",
      `flowwright_event_appends_total ${r.events.appended}`,
      "# HELP flowwright_db_write_duration_ms Total time in instrumented DB writes.",
      "# TYPE flowwright_db_write_duration_ms summary",
      `flowwright_db_write_duration_ms_sum ${r.db.durationMsSum}`,
      `flowwright_db_write_duration_ms_count ${r.db.writes}`,
      "# HELP flowwright_db_busy_total DB writes that hit a SQLite busy/locked error.",
      "# TYPE flowwright_db_busy_total counter",
      `flowwright_db_busy_total ${r.db.busy}`,
      "# HELP flowwright_sse_connections Live SSE run-event streams.",
      "# TYPE flowwright_sse_connections gauge",
      `flowwright_sse_connections ${r.sse.connections}`,
    );
    if (r.outbound !== undefined) {
      const o = r.outbound;
      lines.push(
        "# HELP flowwright_outbound_requests_total Outbound platform requests by route and result.",
        "# TYPE flowwright_outbound_requests_total counter",
        `flowwright_outbound_requests_total{route="proxy",result="ok"} ${o.proxy.ok}`,
        `flowwright_outbound_requests_total{route="proxy",result="error"} ${o.proxy.error}`,
        `flowwright_outbound_requests_total{route="direct",result="ok"} ${o.direct.ok}`,
        `flowwright_outbound_requests_total{route="direct",result="error"} ${o.direct.error}`,
        "# HELP flowwright_outbound_failures_total Outbound failures by sanitized category.",
        "# TYPE flowwright_outbound_failures_total counter",
        ...Object.entries(o.failures).map(([category, n]) => `flowwright_outbound_failures_total{category="${category}"} ${n}`),
      );
    }
    if (r.registration !== undefined) {
      lines.push(
        "# HELP flowwright_registration_attempts_total Self-service registration attempts by outcome.",
        "# TYPE flowwright_registration_attempts_total counter",
        ...Object.entries(r.registration).map(([outcome, n]) => `flowwright_registration_attempts_total{outcome="${outcome}"} ${n}`),
      );
    }
  }
  if (m.notificationDeliveries !== undefined) {
    lines.push(
      "# HELP flowwright_notification_deliveries Notification delivery-queue rows by state.",
      "# TYPE flowwright_notification_deliveries gauge",
      ...Object.entries(m.notificationDeliveries).map(([state, n]) => `flowwright_notification_deliveries{state="${state}"} ${n}`),
    );
  }
  if (m.digestBacklog !== undefined) {
    lines.push("# HELP flowwright_digest_backlog Closed digest windows awaiting delivery.", "# TYPE flowwright_digest_backlog gauge", `flowwright_digest_backlog ${m.digestBacklog}`);
  }
  if (m.notificationEventsUnprocessed !== undefined) {
    lines.push(
      "# HELP flowwright_notification_events_unprocessed Notification outbox events awaiting dispatch.",
      "# TYPE flowwright_notification_events_unprocessed gauge",
      `flowwright_notification_events_unprocessed ${m.notificationEventsUnprocessed}`,
    );
    if (m.notificationEventsOldestAgeMs != null) {
      lines.push(
        "# HELP flowwright_notification_events_oldest_age_ms Age of the oldest unprocessed notification event.",
        "# TYPE flowwright_notification_events_oldest_age_ms gauge",
        `flowwright_notification_events_oldest_age_ms ${m.notificationEventsOldestAgeMs}`,
      );
    }
  }
  if (m.emailCircuitOpen !== undefined) {
    lines.push("# HELP flowwright_email_circuit_open 1 while the email circuit breaker is open.", "# TYPE flowwright_email_circuit_open gauge", `flowwright_email_circuit_open ${m.emailCircuitOpen}`);
  }
  return lines.join("\n") + "\n";
}
