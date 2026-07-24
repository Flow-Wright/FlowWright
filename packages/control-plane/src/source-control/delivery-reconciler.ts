/**
 * Delivery reconciler. A periodic sweep that re-drives provider
 * webhook deliveries that inline processing missed (a `received` delivery older
 * than a grace window — e.g. the process crashed between accept and process) or
 * that `failed` under the attempt ceiling. It re-processes from the delivery's
 * stored, non-sensitive normalized event, so no payload re-fetch is needed; run
 * creation stays idempotent via the delivery id.
 *
 * `tick(now)` is injectable so tests drive it with a fixed clock instead of the timer.
 */
import type { ServiceContext } from "../services/index.js";
import { processDelivery, MAX_DELIVERY_ATTEMPTS } from "./webhook-ingest.js";

export interface DeliveryReconcilerOptions {
  ctx: ServiceContext;
  /** Grace period before a still-`received` delivery is considered orphaned. Default 30s. */
  graceMs?: number;
  /** How often to sweep. Default 60s. */
  intervalMs?: number;
  /** Max deliveries re-driven per sweep. Default 50. */
  batch?: number;
}

export interface DeliveryReconciler {
  tick(now: number): Promise<void>;
  start(): void;
  stop(): void;
}

export function createDeliveryReconciler(opts: DeliveryReconcilerOptions): DeliveryReconciler {
  const graceMs = opts.graceMs ?? 30_000;
  const intervalMs = opts.intervalMs ?? 60_000;
  const batch = opts.batch ?? 50;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function tick(now: number): Promise<void> {
    // Only one replica sweeps at a time. Whole-tick advisory lock, not a per-row
    // lease — processing is already delivery-id idempotent, so this only trims
    // duplicate provider work; go per-row-lease if one sweep outgrows one replica.
    await opts.ctx.store.withAdvisoryLock("scm:reconcile:delivery", async () => {
      const pending = await opts.ctx.store.listPendingDeliveries({ maxAttempts: MAX_DELIVERY_ATTEMPTS, receivedBefore: now - graceMs, limit: batch });
      for (const d of pending) await processDelivery(opts.ctx, d.id);
    });
  }

  return {
    tick,
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => void tick((opts.ctx.now ?? Date.now)()), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
