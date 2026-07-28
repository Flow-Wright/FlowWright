/**
 * Email delivery worker: lease-claims due `notification_deliveries`
 * rows, renders trusted templates, and sends through an injected adapter. The
 * SMTP transport lives in the server host — this module is dependency-free and
 * testable with a fake adapter. Sends happen outside any transaction; the state
 * machine (pending → claimed → delivered | retry_wait | permanently_failed) and
 * lease expiry make crashes recoverable without duplicates.
 *
 * Closed digest windows become one `email_digest` delivery per
 * user; per-user/workspace/instance rate limits defer (never drop) optional
 * sends while mandatory security mail bypasses; a circuit breaker pauses
 * claiming after consecutive transient provider failures.
 */
import { randomUUID } from "node:crypto";
import type { NotificationDeliveryRow, NotificationRow, RunStore } from "@flowwright/runtime";
import { renderDigestEmail, renderNotificationEmail, type RenderedEmail } from "./email-templates.js";
import { renderWebhookPayload, sendWebhook } from "./notifications-webhook.js";
import { NOTIFICATION_EVENT_CATALOG, type NotificationEventType } from "./notifications.js";
import { createRateLimiter, type RateLimiter } from "./rate-limit.js";

export interface EmailSendResult {
  providerMessageId?: string;
}

/** A send failure, classified so the worker knows whether to retry. */
export class EmailSendError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly transient: boolean,
  ) {
    super(message);
    this.name = "EmailSendError";
  }
}

export interface EmailDeliveryAdapter {
  send(mail: RenderedEmail, idempotencyKey: string): Promise<EmailSendResult>;
}

export interface EmailRateLimits {
  perUserPerHour?: number;
  perWorkspacePerHour?: number;
  perInstancePerHour?: number;
}

export interface EmailWorkerDeps {
  store: RunStore;
  /** Email transport; absent on webhook-only hosts (email rows then defer). */
  adapter?: EmailDeliveryAdapter;
  externalBaseUrl: string;
  now: () => number;
  /** Attempts before a transient failure becomes permanent. Default 8. */
  maxAttempts?: number;
  /** Hourly send caps; mandatory security mail bypasses. Defaults are generous. */
  rateLimits?: EmailRateLimits;
  /** Workspace webhook channel sender deps; absent → webhook rows defer. */
  webhooks?: { fetch: typeof globalThis.fetch; secretKey: Buffer };
  workerId?: string;
  log?: (msg: string) => void;
}

/** Exponential backoff with full jitter: min(30s·2^attempt, 1h) · (0.5 + rand/2). */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000 * 2 ** attempt, 3_600_000);
  return Math.round(base * (0.5 + random() / 2));
}

const LEASE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DIGEST_BATCH = 10;

/** The event type encoded in a notification's template key. */
function eventTypeOf(n: NotificationRow): string {
  return n.titleKey.replace(/^notifications\./, "").replace(/\.title$/, "");
}

function isMandatory(n: NotificationRow): boolean {
  return NOTIFICATION_EVENT_CATALOG[eventTypeOf(n) as NotificationEventType]?.mandatory === true;
}

/** Per-scope hourly token buckets. In-memory per-process — one email worker
 * per server today; counters would need persisting for multi-worker delivery. */
interface SendLimiters {
  user: RateLimiter;
  workspace: RateLimiter;
  instance: RateLimiter;
}

function createSendLimiters(limits: EmailRateLimits = {}): SendLimiters {
  return {
    user: createRateLimiter({ limit: limits.perUserPerHour ?? 50, windowMs: HOUR_MS }),
    workspace: createRateLimiter({ limit: limits.perWorkspacePerHour ?? 500, windowMs: HOUR_MS }),
    instance: createRateLimiter({ limit: limits.perInstancePerHour ?? 2_000, windowMs: HOUR_MS }),
  };
}

export interface EmailWorkerState {
  limiters: SendLimiters;
  consecutiveFailures: number;
  openUntil: number;
  consecutiveOpens: number;
  /** Per-channel webhook circuits — a dead customer webhook must not open the email circuit. */
  webhookCircuits: Map<string, { consecutiveFailures: number; openUntil: number }>;
}

export function createEmailWorkerState(rateLimits?: EmailRateLimits): EmailWorkerState {
  return { limiters: createSendLimiters(rateLimits), consecutiveFailures: 0, openUntil: 0, consecutiveOpens: 0, webhookCircuits: new Map() };
}

const CIRCUIT_THRESHOLD = 5;

/**
 * One delivery pass: turn closed digest windows into deliveries, then claim due
 * rows and send. Returns rows claimed (0 while the circuit is open).
 */
export async function runEmailDeliveryPass(deps: EmailWorkerDeps, state: EmailWorkerState = createEmailWorkerState(deps.rateLimits), batch = 20): Promise<number> {
  const now = deps.now();
  if (state.openUntil > now) return 0; // circuit open: don't hammer a failing provider

  // Closed digest windows → one email_digest delivery each (idempotent: the
  // digest key IS the unique idempotency key).
  for (const digestKey of await deps.store.listDueDigestKeys(now, DIGEST_BATCH)) {
    const items = await deps.store.listNotificationDigestItems(digestKey);
    const first = items[0];
    if (first === undefined) continue;
    const userId = digestKey.slice(0, digestKey.indexOf(":"));
    const user = await deps.store.getUser(userId);
    await deps.store.insertNotificationDeliveries([
      {
        id: randomUUID(),
        notificationId: first.notificationId,
        channel: "email_digest",
        destinationRef: user?.email ?? null,
        state: "pending",
        idempotencyKey: digestKey,
        scheduledAt: now,
        claimedAt: null,
        claimedBy: null,
        leaseExpiresAt: null,
        attemptCount: 0,
        lastAttemptAt: null,
        deliveredAt: null,
        providerMessageId: null,
        lastErrorCode: null,
        lastError: null,
      },
    ]);
  }

  const claimed = await deps.store.claimDueNotificationDeliveries(deps.workerId ?? "server", now, LEASE_MS, batch);
  for (const d of claimed) {
    const at = deps.now();
    try {
      const outcome = await deliverOne(deps, state, d);
      if (outcome === "suppressed") {
        await deps.store.failNotificationDelivery(d.id, { at, errorCode: "recipient_unverified", error: "recipient no longer has a verified address" });
        continue;
      }
      if (outcome === "deferred") {
        await deps.store.failNotificationDelivery(d.id, { at, errorCode: "channel_unavailable", error: "channel sender not configured on this host; deferred", retryAt: at + 300_000 });
        continue;
      }
      if (outcome === "rate_limited") {
        // Deferred, not dropped: retry after the window has room. Generous vs
        // maxAttempts; flag if bursts routinely exhaust attempts.
        await deps.store.failNotificationDelivery(d.id, { at, errorCode: "rate_limited", error: "hourly send cap reached; deferred", retryAt: at + 300_000 + Math.round(Math.random() * 600_000) });
        continue;
      }
      if (d.channel === "email_digest") await deps.store.deleteNotificationDigestItems(d.idempotencyKey);
      await deps.store.completeNotificationDelivery(d.id, { at, ...(outcome.providerMessageId !== undefined ? { providerMessageId: outcome.providerMessageId } : {}) });
      if (d.channel === "webhook" && d.destinationRef !== null) {
        await deps.store.recordNotificationChannelOutcome(d.destinationRef, { at, error: null });
        state.webhookCircuits.delete(d.destinationRef);
      } else {
        state.consecutiveFailures = 0;
        state.consecutiveOpens = 0;
      }
    } catch (e) {
      const code = e instanceof EmailSendError ? e.code : "unknown";
      const transient = e instanceof EmailSendError ? e.transient : true; // unknown errors retry (safe default)
      const message = e instanceof Error ? e.message : String(e);
      const retry = transient && d.attemptCount + 1 < (deps.maxAttempts ?? 8);
      await deps.store.failNotificationDelivery(d.id, { at, errorCode: code, error: message.slice(0, 500), ...(retry ? { retryAt: at + backoffMs(d.attemptCount + 1) } : {}) });
      deps.log?.(`email delivery ${d.id} attempt ${d.attemptCount + 1} failed (${code}): ${message}`);
      if (transient) {
        if (d.channel === "webhook" && d.destinationRef !== null) {
          // Per-channel circuit: only this channel's rows back off.
          const c = state.webhookCircuits.get(d.destinationRef) ?? { consecutiveFailures: 0, openUntil: 0 };
          c.consecutiveFailures += 1;
          if (c.consecutiveFailures >= CIRCUIT_THRESHOLD) {
            c.openUntil = at + 900_000;
            c.consecutiveFailures = 0;
            deps.log?.(`webhook channel ${d.destinationRef} circuit opened for 15m`);
          }
          state.webhookCircuits.set(d.destinationRef, c);
        } else {
          state.consecutiveFailures += 1;
          if (state.consecutiveFailures >= CIRCUIT_THRESHOLD) {
            state.consecutiveOpens += 1;
            state.openUntil = at + Math.min(60_000 * 2 ** (state.consecutiveOpens - 1), 900_000);
            state.consecutiveFailures = 0;
            deps.log?.(`email circuit opened until ${new Date(state.openUntil).toISOString()} after repeated provider failures`);
            break; // stop working this batch
          }
        }
      }
      if (d.channel === "webhook" && d.destinationRef !== null) {
        await deps.store.recordNotificationChannelOutcome(d.destinationRef, { at, error: message });
      }
    }
  }
  return claimed.length;
}

async function deliverOne(deps: EmailWorkerDeps, state: EmailWorkerState, d: NotificationDeliveryRow): Promise<EmailSendResult | "suppressed" | "rate_limited" | "deferred"> {
  if (d.channel === "webhook") return deliverWebhook(deps, state, d);
  if (deps.adapter === undefined) return "deferred"; // webhook-only host: email rows wait
  const notification = await deps.store.getNotification(d.notificationId);
  if (notification === null) return "suppressed";
  // Re-check at send time: the address may have changed or been un-verified
  // between enqueue and send.
  const user = await deps.store.getUser(notification.userId);
  if (user === null || user.email === null || user.emailVerifiedAt === null) return "suppressed";
  if (d.channel !== "email_digest" && user.email !== d.destinationRef) return "suppressed";

  // Hourly caps with a mandatory-security reserve: security mail always sends.
  if (!isMandatory(notification)) {
    const wsKey = `email:ws:${notification.workspaceId ?? "-"}`;
    if (!state.limiters.user.check(`email:user:${user.id}`).allowed || !state.limiters.workspace.check(wsKey).allowed || !state.limiters.instance.check("email:instance").allowed) {
      return "rate_limited";
    }
  }

  if (d.channel === "email_digest") {
    const items = await deps.store.listNotificationDigestItems(d.idempotencyKey);
    const notifications: NotificationRow[] = [];
    for (const item of items) {
      const n = await deps.store.getNotification(item.notificationId);
      if (n !== null) notifications.push(n);
    }
    if (notifications.length === 0) return "suppressed";
    return deps.adapter!.send(renderDigestEmail(notifications, user.email, { externalBaseUrl: deps.externalBaseUrl }), d.idempotencyKey);
  }
  return deps.adapter!.send(renderNotificationEmail(notification, user.email, { externalBaseUrl: deps.externalBaseUrl }), d.idempotencyKey);
}

async function deliverWebhook(deps: EmailWorkerDeps, state: EmailWorkerState, d: NotificationDeliveryRow): Promise<EmailSendResult | "suppressed" | "rate_limited" | "deferred"> {
  if (deps.webhooks === undefined) return "deferred"; // no outbound sender on this host
  if (d.destinationRef === null) return "suppressed";
  const circuit = state.webhookCircuits.get(d.destinationRef);
  if (circuit !== undefined && circuit.openUntil > deps.now()) return "deferred";
  const channel = await deps.store.getNotificationChannel(d.destinationRef);
  if (channel === null || !channel.enabled) return "suppressed";
  const event = await deps.store.getNotificationEvent(d.notificationId);
  if (event === null) return "suppressed"; // event pruned before delivery (theoretical)
  // Workspace + instance caps only; channels have no user scope. Mandatory
  // events never carry a workspace, so no bypass is needed here.
  if (!state.limiters.workspace.check(`webhook:ws:${channel.workspaceId}`).allowed || !state.limiters.instance.check("webhook:instance").allowed) {
    return "rate_limited";
  }
  await sendWebhook({ fetch: deps.webhooks.fetch, secretKey: deps.webhooks.secretKey }, channel, renderWebhookPayload(channel.format, event, { externalBaseUrl: deps.externalBaseUrl }));
  return {};
}

/** Poll loop, one per server (mirrors the notification dispatcher). */
export function startEmailDeliveryWorker(deps: EmailWorkerDeps, intervalMs = 5_000): { stop: () => void; circuitOpen: () => boolean } {
  const state = createEmailWorkerState(deps.rateLimits);
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await runEmailDeliveryPass(deps, state);
    } catch (e) {
      deps.log?.(`email delivery pass failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  if ("unref" in timer) (timer as unknown as { unref: () => void }).unref();
  void tick();
  return { stop: () => clearInterval(timer), circuitOpen: () => state.openUntil > deps.now() };
}
