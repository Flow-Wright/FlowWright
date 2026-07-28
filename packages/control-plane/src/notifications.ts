/**
 * User notifications: a typed event allowlist, a durable
 * outbox written next to the domain change, and a dispatcher that fans events
 * out into per-user inbox rows.
 *
 * Idempotency is structural: `notification_events.dedupe_key` is unique (an
 * event emitted twice inserts once) and `notifications(event_id, user_id)` is
 * unique (a re-dispatched event never duplicates an inbox row), so replays and
 * concurrent dispatchers are harmless.
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  NotificationDeliveryRow,
  NotificationEventRow,
  NotificationPreferenceRow,
  NotificationRow,
  NotificationSubscriptionRow,
  RunStore,
  WorkspaceMemberRow,
} from "@flowwright/runtime";

/** The reviewed event allowlist for this slice. Producers cannot emit other types. */
export const NOTIFICATION_EVENT_CATALOG = {
  "run.failed": { category: "run", severity: "error", kind: "informational", mandatory: false },
  "run.succeeded": { category: "run", severity: "success", kind: "informational", mandatory: false },
  "security.password_changed": { category: "security", severity: "warning", kind: "informational", mandatory: true },
  "security.email_changed": { category: "security", severity: "warning", kind: "informational", mandatory: true },
  "security.token_created": { category: "security", severity: "warning", kind: "informational", mandatory: true },
  "workspace.member.added": { category: "membership", severity: "info", kind: "informational", mandatory: false },
  "workspace.member.role_changed": { category: "membership", severity: "info", kind: "informational", mandatory: false },
  // Operational: fleet health alerts routed to instance admins, opt-out via preferences.
  "worker.heartbeat_lost": { category: "operational", severity: "error", kind: "informational", mandatory: false },
} as const;

export type NotificationEventType = keyof typeof NOTIFICATION_EVENT_CATALOG;

/** Events a workspace channel can actually receive. Channels are workspace-scoped
 * and dispatch skips any event with no workspace, so security and operational
 * events — always emitted with `workspaceId: null` — would be accepted as a filter
 * and then silently never delivered. */
export const CHANNEL_DELIVERABLE_EVENTS: readonly string[] = Object.entries(NOTIFICATION_EVENT_CATALOG)
  .filter(([, meta]) => meta.category === "run" || meta.category === "membership")
  .map(([type]) => type);

/** Categories a user can tune in preferences (security is mandatory, so not listed). */
export const PREFERENCE_CATEGORIES = ["run", "membership", "operational"] as const;

/** In-app delivery defaults per event type when no preference row matches. */
const INSTANCE_DEFAULTS: Record<NotificationEventType, boolean> = {
  "run.failed": true,
  // Successes are opt-in (doc 28) — except a recovery, which follows run.failed's rules.
  "run.succeeded": false,
  "security.password_changed": true,
  "security.email_changed": true,
  "security.token_created": true,
  "workspace.member.added": true,
  "workspace.member.role_changed": true,
  "worker.heartbeat_lost": true,
};

export interface EmitNotificationInput {
  type: NotificationEventType;
  workspaceId?: string | null;
  projectId?: string | null;
  sourceType: string;
  sourceId: string;
  actorId?: string | null;
  occurredAt: number;
  dedupeKey: string;
  /** Ids + safe display facts only — never secrets, tokens, or raw logs. */
  payload: Record<string, unknown>;
}

/** Write one event into the durable outbox. Duplicate `dedupeKey` is a no-op. */
export async function emitNotificationEvent(store: RunStore, e: EmitNotificationInput): Promise<boolean> {
  const meta = NOTIFICATION_EVENT_CATALOG[e.type];
  return store.insertNotificationEvent({
    id: randomUUID(),
    workspaceId: e.workspaceId ?? null,
    projectId: e.projectId ?? null,
    eventType: e.type,
    category: meta.category,
    severity: meta.severity,
    kind: meta.kind,
    sourceType: e.sourceType,
    sourceId: e.sourceId,
    actorId: e.actorId ?? null,
    occurredAt: e.occurredAt,
    dedupeKey: e.dedupeKey,
    payload: e.payload,
    processedAt: null,
    processingAttempts: 0,
    lastError: null,
  });
}

/**
 * Wrap a store so every terminal `finishRun` also writes a run outbox event.
 * Both the server and the worker route run completion through `finishRun`, so
 * wrapping the store at open time covers every completion path. Outbox failures
 * never fail the run bookkeeping itself.
 */
export function withNotificationOutbox(store: RunStore, opts: { log?: (msg: string) => void } = {}): RunStore {
  const finishRun: RunStore["finishRun"] = async (id, p) => {
    await store.finishRun(id, p);
    if (p.status !== "failed" && p.status !== "success") return; // cancellations are user-initiated; no notification
    try {
      const run = await store.getRun(id);
      if (run === null) return;
      await emitNotificationEvent(store, {
        type: p.status === "failed" ? "run.failed" : "run.succeeded",
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        sourceType: "run",
        sourceId: id,
        occurredAt: p.finishedAt,
        dedupeKey: `run.${p.status === "failed" ? "failed" : "succeeded"}:${id}`,
        payload: { runId: id, pipeline: run.pipeline, status: p.status, projectId: run.projectId, workspaceId: run.workspaceId, triggeredBy: run.triggeredBy },
      });
    } catch (e) {
      opts.log?.(`notification outbox write failed for run ${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  return new Proxy(store, {
    get: (target, prop, receiver) => (prop === "finishRun" ? finishRun : Reflect.get(target, prop, receiver)),
  });
}

export type InAppMode = "default" | "enabled" | "disabled";

export interface ResolveRecipientsInput {
  event: NotificationEventRow;
  /** Workspace members for the event's workspace — service accounts already excluded by the caller or here. */
  members: Array<Pick<WorkspaceMemberRow, "userId" | "role"> & { kind: "human" | "service" }>;
  /** Subscriptions matching the event's project/run resources. */
  subscriptions: NotificationSubscriptionRow[];
  /** Preference rows for all candidate users plus the workspace-default `'*'` rows. */
  prefs: NotificationPreferenceRow[];
  /** The run initiator resolved to a human user id, when it maps to one. */
  initiatorUserId?: string | null;
  /** True when a success follows a failed run for the same project (a recovery). */
  recovered?: boolean;
}

export interface ResolvedNotification {
  userId: string;
  titleKey: string;
  bodyKey: string;
  renderData: Record<string, unknown>;
  actionType: string | null;
  actionTarget: string | null;
  /** Resolved email delivery mode: security is always immediate; everything else
   * is opt-in via preferences. */
  emailMode: "immediate" | "digest" | "off";
}

/**
 * Pure fan-out: which users get an inbox row for this event, and with what
 * template keys. Precedence for optional events: user preference row >
 * workspace-default (`'*'`) row > instance default. Mandatory (security) events
 * ignore preferences entirely.
 */
export function resolveRecipients(input: ResolveRecipientsInput): ResolvedNotification[] {
  const { event } = input;
  const type = event.eventType as NotificationEventType;
  const meta = NOTIFICATION_EVENT_CATALOG[type];
  if (meta === undefined) return []; // unknown type fails closed (doc 28)

  const humans = new Map(input.members.filter((m) => m.kind === "human").map((m) => [m.userId, m] as const));
  const candidates = new Set<string>();
  const recovered = input.recovered === true;

  switch (type) {
    case "run.failed":
    case "run.succeeded": {
      for (const s of input.subscriptions) {
        if (s.eventFilter.length > 0 && !s.eventFilter.includes(effectiveRunType(type, recovered))) continue;
        candidates.add(s.userId);
      }
      if (input.initiatorUserId != null) candidates.add(input.initiatorUserId);
      break;
    }
    case "security.password_changed":
    case "security.email_changed":
    case "security.token_created": {
      const affected = event.payload.userId;
      if (typeof affected === "string") candidates.add(affected);
      break;
    }
    case "workspace.member.added":
    case "workspace.member.role_changed": {
      const affected = event.payload.userId;
      if (typeof affected === "string") candidates.add(affected);
      for (const m of humans.values()) if (m.role === "workspace_admin") candidates.add(m.userId);
      break;
    }
    case "worker.heartbeat_lost": {
      // Operational events carry no workspace; fanOut loaded instance admins as
      // `members`, so every human here is an operator who should be alerted.
      for (const m of humans.values()) candidates.add(m.userId);
      break;
    }
  }

  const out: ResolvedNotification[] = [];
  for (const userId of candidates) {
    // Security events target the affected user directly (no workspace); other
    // events only reach current workspace members. Service accounts never receive.
    if (meta.category !== "security" && event.workspaceId !== null && !humans.has(userId)) continue;
    if (!meta.mandatory && !inAppEnabled(userId, event, type, recovered, input.prefs)) continue;
    out.push({
      userId,
      titleKey: `notifications.${effectiveRunType(type, recovered)}.title`,
      bodyKey: `notifications.${effectiveRunType(type, recovered)}.body`,
      renderData: event.payload,
      actionType: meta.category === "run" ? "run" : null,
      actionTarget: meta.category === "run" ? event.sourceId : null,
      emailMode: resolveEmailMode(userId, event, type, input.prefs),
    });
  }
  return out;
}

/** `run.succeeded` renders/filters as `run.recovered` when it ended a failure streak. */
function effectiveRunType(type: NotificationEventType, recovered: boolean): string {
  return type === "run.succeeded" && recovered ? "run.recovered" : type;
}

/** Same precedence walk as {@link inAppEnabled}, over `email_mode`. Instance
 * default: off (email is opt-in), except mandatory security ⇒ immediate. */
function resolveEmailMode(userId: string, event: NotificationEventRow, type: NotificationEventType, prefs: NotificationPreferenceRow[]): "immediate" | "digest" | "off" {
  const meta = NOTIFICATION_EVENT_CATALOG[type];
  if (meta.mandatory) return "immediate";
  const ws = event.workspaceId ?? "";
  const scopes: Array<[string, string]> = [
    [userId, ws],
    [userId, ""],
    ["*", ws],
  ];
  for (const [uid, wsid] of scopes) {
    for (const eventType of [type as string, ""]) {
      const row = prefs.find((p) => p.userId === uid && p.workspaceId === wsid && p.category === meta.category && p.eventType === eventType);
      if (row !== undefined && row.emailMode !== "default") {
        return row.emailMode === "immediate" || row.emailMode === "digest" ? row.emailMode : "off";
      }
    }
  }
  return "off";
}

function inAppEnabled(userId: string, event: NotificationEventRow, type: NotificationEventType, recovered: boolean, prefs: NotificationPreferenceRow[]): boolean {
  const meta = NOTIFICATION_EVENT_CATALOG[type];
  const ws = event.workspaceId ?? "";
  // Most-specific first: user rows before '*' workspace-default rows; event-type
  // rows before category rows; workspace-scoped rows before global ('') rows.
  const scopes: Array<[string, string]> = [
    [userId, ws],
    [userId, ""],
    ["*", ws],
  ];
  for (const [uid, wsid] of scopes) {
    for (const eventType of [type as string, ""]) {
      const row = prefs.find((p) => p.userId === uid && p.workspaceId === wsid && p.category === meta.category && p.eventType === eventType);
      if (row !== undefined && row.inAppMode !== "default") return row.inAppMode === "enabled";
    }
  }
  // A recovery is as notification-worthy as the failure it ends.
  if (type === "run.succeeded" && recovered) return INSTANCE_DEFAULTS["run.failed"];
  return INSTANCE_DEFAULTS[type];
}

export interface DispatchDeps {
  store: RunStore;
  now: () => number;
  /** Inbox retention for stamped `expires_at`. */
  retentionMs?: number;
  /** When set, immediate-mode recipients with a verified address also get an
   * email `notification_deliveries` row. */
  email?: { enabled: boolean };
  /** When set, workspace notification channels get one webhook delivery per event. */
  channels?: { enabled: boolean };
  log?: (msg: string) => void;
}

/** Deterministic per (event, user), so a re-dispatched event reproduces the same
 * notification id — and therefore the same delivery idempotency key. */
function notificationIdFor(eventId: string, userId: string): string {
  return createHash("sha256").update(`${eventId}:${userId}`).digest("hex").slice(0, 32);
}

/**
 * The UTC ms at which the user's current digest window closes: the next
 * occurrence of `digestHour` (local, default 8) in `timezone` (IANA, default
 * UTC) strictly after `nowMs`. Scans forward hour by hour, so DST transitions
 * resolve deterministically (a spring-forward's missing hour lands on the next
 * real local hour; a fall-back's repeated hour picks the first occurrence).
 */
export function digestWindowClose(nowMs: number, timezone: string | null, digestHour: number | null): number {
  const hour = digestHour ?? 8;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: timezone ?? "UTC", hour: "numeric", hourCycle: "h23" });
  } catch {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", hourCycle: "h23" });
  }
  const HOUR_MS = 3_600_000;
  const base = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  for (let i = 1; i <= 26; i++) {
    const candidate = base + i * HOUR_MS;
    if (Number(fmt.format(new Date(candidate))) === hour) return candidate;
  }
  // Unreachable for a valid hour (every local hour occurs within 26h), but a
  // deterministic fallback beats an exception in the dispatcher.
  return base + 24 * HOUR_MS;
}

const DEFAULT_RETENTION_MS = 90 * 24 * 3_600_000;

/** One dispatcher pass: fan unprocessed outbox events out to inbox rows. Returns events processed. */
export async function dispatchNotificationEvents(deps: DispatchDeps, batch = 50): Promise<number> {
  const events = await deps.store.listUnprocessedNotificationEvents(batch);
  let channelCache: import("@flowwright/runtime").NotificationChannelRow[] | null = null;
  for (const event of events) {
    try {
      const resolved = await fanOut(deps.store, event);
      const notifications = resolved.map(
        (r): NotificationRow => ({
          id: notificationIdFor(event.id, r.userId),
          eventId: event.id,
          userId: r.userId,
          workspaceId: event.workspaceId,
          projectId: event.projectId,
          titleKey: r.titleKey,
          bodyKey: r.bodyKey,
          renderData: r.renderData,
          severity: event.severity,
          kind: event.kind,
          actionType: r.actionType,
          actionTarget: r.actionTarget,
          createdAt: deps.now(),
          readAt: null,
          resolvedAt: null,
          archivedAt: null,
          expiresAt: deps.now() + (deps.retentionMs ?? DEFAULT_RETENTION_MS),
        }),
      );
      if (notifications.length > 0) await deps.store.insertNotifications(notifications);
      if (deps.email?.enabled === true) {
        const deliveries: NotificationDeliveryRow[] = [];
        for (const r of resolved) {
          if (r.emailMode === "off") continue;
          const user = await deps.store.getUser(r.userId);
          if (user === null || user.email === null || user.emailVerifiedAt === null) continue;
          if (r.emailMode === "digest") {
            // Grouped into the digest window open at the event's occurrence —
            // derived from occurredAt (not now) so a crash-replayed dispatch
            // reproduces the same digest key and can't double-book the item.
            await deps.store.insertNotificationDigestItems([
              { digestKey: `${r.userId}:${digestWindowClose(event.occurredAt, user.timezone, user.digestHour)}`, notificationId: notificationIdFor(event.id, r.userId), addedAt: deps.now() },
            ]);
            continue;
          }
          deliveries.push({
            id: randomUUID(),
            notificationId: notificationIdFor(event.id, r.userId),
            channel: "email",
            destinationRef: user.email,
            state: "pending",
            idempotencyKey: `${notificationIdFor(event.id, r.userId)}:email`,
            scheduledAt: deps.now(),
            claimedAt: null,
            claimedBy: null,
            leaseExpiresAt: null,
            attemptCount: 0,
            lastAttemptAt: null,
            deliveredAt: null,
            providerMessageId: null,
            lastErrorCode: null,
            lastError: null,
          });
        }
        if (deliveries.length > 0) await deps.store.insertNotificationDeliveries(deliveries);
      }
      if (deps.channels?.enabled === true && event.workspaceId !== null) {
        if (channelCache === null) channelCache = await deps.store.listEnabledNotificationChannels();
        const matches = channelCache.filter((c) => c.workspaceId === event.workspaceId && (c.events.length === 0 || c.events.includes(event.eventType)));
        if (matches.length > 0) {
          await deps.store.insertNotificationDeliveries(
            matches.map((c) => ({
              id: randomUUID(),
              // Workspace channels render from the EVENT (they may have zero
              // individual recipients), so notification_id carries the event id
              // for channel "webhook" — there is no FK to conflict with.
              notificationId: event.id,
              channel: "webhook",
              destinationRef: c.id,
              state: "pending" as const,
              idempotencyKey: `${event.id}:webhook:${c.id}`,
              scheduledAt: deps.now(),
              claimedAt: null,
              claimedBy: null,
              leaseExpiresAt: null,
              attemptCount: 0,
              lastAttemptAt: null,
              deliveredAt: null,
              providerMessageId: null,
              lastErrorCode: null,
              lastError: null,
            })),
          );
        }
      }
      await deps.store.markNotificationEventProcessed(event.id, { at: deps.now() });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      deps.log?.(`notification dispatch failed for event ${event.id}: ${message}`);
      await deps.store.markNotificationEventProcessed(event.id, { at: deps.now(), error: message });
    }
  }
  return events.length;
}

/** Load the fan-out inputs for one event and resolve its recipients. */
async function fanOut(store: RunStore, event: NotificationEventRow): Promise<ResolvedNotification[]> {
  const members: ResolveRecipientsInput["members"] = [];
  if (event.category === "operational") {
    // Operational alerts have no workspace — the operator audience is every
    // human instance admin.
    for (const u of await store.listUsers()) {
      if (u.role === "admin" && u.kind === "human") members.push({ userId: u.id, role: "workspace_admin", kind: "human" });
    }
  } else if (event.workspaceId !== null) {
    const rows = await store.listWorkspaceMembers(event.workspaceId);
    for (const m of rows) {
      const user = await store.getUser(m.userId);
      if (user !== null) members.push({ userId: m.userId, role: m.role, kind: user.kind });
    }
  }

  const subscriptions: NotificationSubscriptionRow[] = [];
  if (event.category === "run") {
    if (event.projectId !== null) subscriptions.push(...(await store.listNotificationSubscriptions({ resourceType: "project", resourceId: event.projectId })));
    subscriptions.push(...(await store.listNotificationSubscriptions({ resourceType: "run", resourceId: event.sourceId })));
  }

  let initiatorUserId: string | null = null;
  const triggeredBy = event.payload.triggeredBy;
  if (event.category === "run" && typeof triggeredBy === "string" && triggeredBy.length > 0) {
    const user = await store.getUserByName(triggeredBy);
    if (user !== null && user.kind === "human") initiatorUserId = user.id;
  }

  let recovered = false;
  if (event.eventType === "run.succeeded" && event.projectId !== null) {
    const prior = await store.listProjectRuns(event.projectId, 5);
    const before = prior.find((r) => r.id !== event.sourceId && (r.status === "failed" || r.status === "success"));
    recovered = before?.status === "failed";
  }

  const candidateIds = new Set<string>(members.map((m) => m.userId));
  for (const s of subscriptions) candidateIds.add(s.userId);
  if (initiatorUserId !== null) candidateIds.add(initiatorUserId);
  const prefs: NotificationPreferenceRow[] = [];
  for (const uid of candidateIds) prefs.push(...(await store.listNotificationPreferences(uid)));
  prefs.push(...(await store.listNotificationPreferences("*")));

  // Security events may target a user outside any workspace membership list —
  // resolveRecipients bypasses the membership check for them, but the affected
  // user must still be a human.
  if (event.category === "security") {
    const affected = event.payload.userId;
    if (typeof affected === "string") {
      const user = await store.getUser(affected);
      if (user === null || user.kind !== "human") return [];
    }
  }

  return resolveRecipients({ event, members, subscriptions, prefs, initiatorUserId, recovered });
}

/**
 * Poll the outbox on an interval and fan events out.
 * Single-dispatcher poll; a SKIP LOCKED claim would be needed if more than one
 * server dispatches (the unique constraints already make concurrent dispatch
 * safe, just wasteful).
 */
export function startNotificationDispatcher(deps: DispatchDeps, intervalMs = 5_000): { stop: () => void } {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await dispatchNotificationEvents(deps);
    } catch (e) {
      deps.log?.(`notification dispatcher pass failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  if ("unref" in timer) (timer as unknown as { unref: () => void }).unref();
  void tick();
  return { stop: () => clearInterval(timer) };
}

// --- service layer (inbox, preferences, subscriptions) ----------------------

import type {
  MarkNotificationsReadRequest,
  NotificationDto,
  NotificationPageDto,
  NotificationPatchRequest,
  NotificationPreferencesDto,
  NotificationSubscriptionDto,
  UnreadCountDto,
} from "@flowwright/api-contract";
import {
  parseCreateNotificationSubscriptionRequest,
  parseMarkNotificationsReadRequest,
  parseNotificationPatchRequest,
  parsePutNotificationPreferencesRequest,
} from "@flowwright/api-contract";
import type { Principal } from "./auth.js";
import { recordAudit, type ServiceContext, type ServiceError, type ServiceResult } from "./services/index.js";
import { ok, fail } from "./services/index.js";
import { authorizeWorkspaceAction, userActor } from "./workspace-access.js";
import { encodeCursor, decodeCursor } from "./cursor.js";

const clock = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

/** Require a real signed-in user (not the open-server implicit admin or a shared token). */
function requireUser(principal: Principal | null): ServiceResult<Principal> {
  if (principal === null || principal.id === "open" || principal.id === "token") {
    return fail({ kind: "unauthorized", message: "login required", code: "auth.loginRequired" });
  }
  return ok(principal);
}

function toNotificationDto(n: import("@flowwright/runtime").NotificationRow, category: string, eventType: string): NotificationDto {
  return {
    id: n.id,
    category,
    eventType,
    workspaceId: n.workspaceId,
    projectId: n.projectId,
    titleKey: n.titleKey,
    bodyKey: n.bodyKey,
    renderData: n.renderData,
    severity: n.severity,
    kind: n.kind,
    actionType: n.actionType,
    actionTarget: n.actionTarget,
    createdAt: n.createdAt,
    readAt: n.readAt,
    resolvedAt: n.resolvedAt,
    archivedAt: n.archivedAt,
  };
}

export interface ListNotificationsQuery {
  limit?: number;
  cursor?: string;
  unreadOnly?: boolean;
  category?: string;
  workspaceId?: string;
}

/** The caller's inbox page, newest first. Cursor format: `<createdAt>:<id>`. */
export async function listMyNotifications(ctx: ServiceContext, principal: Principal | null, query: ListNotificationsQuery = {}): Promise<ServiceResult<NotificationPageDto>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
  let cursor: { createdAt: number; id: string } | undefined;
  if (query.cursor !== undefined) {
    const payload = decodeCursor(query.cursor);
    if (payload === null) return fail({ kind: "invalid", message: "malformed cursor" });
    const sep = payload.indexOf(":");
    const createdAt = Number(payload.slice(0, sep));
    if (sep <= 0 || !Number.isFinite(createdAt)) return fail({ kind: "invalid", message: "malformed cursor" });
    cursor = { createdAt, id: payload.slice(sep + 1) };
  }
  const rows = await ctx.store.listNotifications(who.value.id, {
    limit: limit + 1,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(query.unreadOnly === true ? { unreadOnly: true } : {}),
    ...(query.category !== undefined ? { category: query.category } : {}),
    ...(query.workspaceId !== undefined ? { workspaceId: query.workspaceId } : {}),
  });
  const page = rows.slice(0, limit);
  const items = page.map((n) => {
    // The template key is `notifications.<event type>.title`, so type and
    // category are derivable without joining the (possibly pruned) event row.
    const type = n.titleKey.replace(/^notifications\./, "").replace(/\.title$/, "");
    const category = type.split(".")[0] ?? "";
    return toNotificationDto(n, category, type);
  });
  const last = page[page.length - 1];
  return ok({ items, nextCursor: rows.length > limit && last !== undefined ? encodeCursor(`${last.createdAt}:${last.id}`) : null });
}

export async function myUnreadNotificationCount(ctx: ServiceContext, principal: Principal | null): Promise<ServiceResult<UnreadCountDto>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  return ok({ unread: await ctx.store.countUnreadNotifications(who.value.id) });
}

export async function updateMyNotification(ctx: ServiceContext, principal: Principal | null, id: string, body: unknown): Promise<ServiceResult<{ ok: true }>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const parsed = parseNotificationPatchRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const p: NotificationPatchRequest = parsed.value;
  const at = clock(ctx);
  const patch: { readAt?: number | null; resolvedAt?: number | null; archivedAt?: number | null } = {
    ...(p.read !== undefined ? { readAt: p.read ? at : null } : {}),
    ...(p.resolved !== undefined ? { resolvedAt: p.resolved ? at : null } : {}),
    ...(p.archived !== undefined ? { archivedAt: p.archived ? at : null } : {}),
  };
  const updated = await ctx.store.updateNotification(who.value.id, id, patch);
  if (!updated) return fail({ kind: "not_found", message: "notification not found" });
  return ok({ ok: true });
}

export async function markMyNotificationsRead(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<{ updated: number }>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const parsed = parseMarkNotificationsReadRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const p: MarkNotificationsReadRequest = parsed.value;
  return ok({ updated: await ctx.store.markNotificationsRead(who.value.id, clock(ctx), p.ids) });
}

export async function getMyNotificationPreferences(ctx: ServiceContext, principal: Principal | null): Promise<ServiceResult<NotificationPreferencesDto>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const rows = await ctx.store.listNotificationPreferences(who.value.id);
  const user = await ctx.store.getUser(who.value.id);
  return ok({
    items: rows.map((r) => ({ workspaceId: r.workspaceId, category: r.category, eventType: r.eventType, inAppMode: r.inAppMode as "default" | "enabled" | "disabled", emailMode: r.emailMode as "default" | "immediate" | "digest" | "off" })),
    emailVerified: user?.emailVerifiedAt != null,
    emailChannelEnabled: ctx.emailAdapter !== undefined,
  });
}

export async function putMyNotificationPreferences(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<NotificationPreferencesDto>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const parsed = parsePutNotificationPreferencesRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const at = clock(ctx);
  await ctx.store.replaceNotificationPreferences(
    who.value.id,
    undefined,
    parsed.value.items.map((i) => ({ userId: who.value.id, workspaceId: i.workspaceId, category: i.category, eventType: i.eventType, inAppMode: i.inAppMode, emailMode: i.emailMode, updatedAt: at })),
  );
  await recordAudit(ctx, "notification.preference.update", who.value.id, { count: parsed.value.items.length });
  return getMyNotificationPreferences(ctx, principal);
}

export async function listMyNotificationSubscriptions(ctx: ServiceContext, principal: Principal | null): Promise<ServiceResult<NotificationSubscriptionDto[]>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const rows = await ctx.store.listNotificationSubscriptions({ userId: who.value.id });
  return ok(rows.map((s) => ({ id: s.id, workspaceId: s.workspaceId, resourceType: s.resourceType as "project" | "run", resourceId: s.resourceId, eventFilter: s.eventFilter, createdAt: s.createdAt })));
}

export async function createMyNotificationSubscription(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<NotificationSubscriptionDto>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const parsed = parseCreateNotificationSubscriptionRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const { resourceType, resourceId, eventFilter } = parsed.value;

  // The watcher must currently be allowed to read the watched resource.
  let workspaceId: string | null = null;
  if (resourceType === "project") {
    const project = await ctx.store.getProject(resourceId);
    if (project === null) return fail({ kind: "not_found", message: "project not found" });
    workspaceId = project.workspaceId;
  } else {
    const run = await ctx.store.getRun(resourceId);
    if (run === null) return fail({ kind: "not_found", message: "run not found" });
    workspaceId = run.workspaceId;
  }
  if (workspaceId === null) return fail({ kind: "invalid", message: "resource has no workspace" });
  const access = await authorizeWorkspaceAction(ctx, userActor(who.value), workspaceId, "read");
  if (!access.ok) return access;

  const sub = { id: ctx.genId(), userId: who.value.id, workspaceId, resourceType, resourceId, eventFilter, createdAt: clock(ctx) };
  const inserted = await ctx.store.insertNotificationSubscription(sub);
  if (!inserted) return fail({ kind: "conflict", message: "already watching this resource" });
  await recordAudit(ctx, "notification.subscription.create", resourceId, { resourceType }, workspaceId);
  return ok({ id: sub.id, workspaceId, resourceType, resourceId, eventFilter, createdAt: sub.createdAt });
}

export async function deleteMyNotificationSubscription(ctx: ServiceContext, principal: Principal | null, id: string): Promise<ServiceResult<{ ok: true }>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const deleted = await ctx.store.deleteNotificationSubscription(who.value.id, id);
  if (!deleted) return fail({ kind: "not_found", message: "subscription not found" });
  await recordAudit(ctx, "notification.subscription.delete", id, {});
  return ok({ ok: true });
}

export async function getWorkspaceNotificationDefaults(ctx: ServiceContext, principal: Principal, workspaceId: string): Promise<ServiceResult<NotificationPreferencesDto>> {
  const access = await authorizeWorkspaceAction(ctx, userActor(principal), workspaceId, "manageSettings");
  if (!access.ok) return access;
  const rows = await ctx.store.listNotificationPreferences("*", workspaceId);
  return ok({ items: rows.map((r) => ({ workspaceId: r.workspaceId, category: r.category, eventType: r.eventType, inAppMode: r.inAppMode as "default" | "enabled" | "disabled", emailMode: r.emailMode as "default" | "immediate" | "digest" | "off" })) });
}

export async function putWorkspaceNotificationDefaults(ctx: ServiceContext, principal: Principal, workspaceId: string, body: unknown): Promise<ServiceResult<NotificationPreferencesDto>> {
  const access = await authorizeWorkspaceAction(ctx, userActor(principal), workspaceId, "manageSettings");
  if (!access.ok) return access;
  const parsed = parsePutNotificationPreferencesRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const at = clock(ctx);
  await ctx.store.replaceNotificationPreferences(
    "*",
    workspaceId,
    parsed.value.items.map((i) => ({ userId: "*", workspaceId, category: i.category, eventType: i.eventType, inAppMode: i.inAppMode, emailMode: i.emailMode, updatedAt: at })),
  );
  await recordAudit(ctx, "notification.defaults.update", workspaceId, { count: parsed.value.items.length }, workspaceId);
  return getWorkspaceNotificationDefaults(ctx, principal, workspaceId);
}

// --- email address verification ----------------------------------------------

import { randomInt } from "node:crypto";
import { hashToken } from "./auth.js";
import { renderVerificationEmail } from "./email-templates.js";

const VERIFY_TTL_MS = 15 * 60_000;
const VERIFY_MAX_ATTEMPTS = 5;

/** Email a 6-digit verification code for the caller's login email. */
export async function requestEmailVerification(ctx: ServiceContext, principal: Principal | null): Promise<ServiceResult<{ ok: true }>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  if (ctx.emailAdapter === undefined) return fail({ kind: "invalid", message: "email delivery is not configured on this server", code: "notifications.emailDisabled" });
  const user = await ctx.store.getUser(who.value.id);
  if (user === null || user.kind !== "human") return fail({ kind: "not_found", message: "user not found" });
  if (user.email === null) return fail({ kind: "invalid", message: "set an email on your profile first", code: "notifications.noEmail" });
  if (user.emailVerifiedAt !== null) return fail({ kind: "conflict", message: "email is already verified", code: "notifications.alreadyVerified" });

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const at = clock(ctx);
  await ctx.store.createLoginChallenge({ id: ctx.genId(), userId: user.id, tokenHash: hashToken(`${user.id}:${code}`), kind: "email_verify", createdAt: at, expiresAt: at + VERIFY_TTL_MS, failedAttempts: 0 });
  try {
    await ctx.emailAdapter.send(renderVerificationEmail(user.email, code), `verify:${user.id}:${at}`);
  } catch (e) {
    return fail({ kind: "invalid", message: `could not send the verification email: ${e instanceof Error ? e.message : String(e)}`, code: "notifications.sendFailed" });
  }
  await recordAudit(ctx, "notification.email.verify_requested", user.id, {});
  return ok({ ok: true });
}

/** Confirm the emailed code and mark the address verified. */
export async function confirmEmailVerification(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<{ ok: true }>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const code = typeof body === "object" && body !== null && typeof (body as { code?: unknown }).code === "string" ? (body as { code: string }).code.trim() : null;
  if (code === null || !/^\d{6}$/.test(code)) return fail({ kind: "invalid", message: "a 6-digit code is required" });

  const now = clock(ctx);
  const challenge = await ctx.store.getUserChallenge(who.value.id, "email_verify", now);
  if (challenge === null) return fail({ kind: "unauthorized", message: "invalid or expired code", code: "notifications.badCode" });
  if (challenge.failedAttempts >= VERIFY_MAX_ATTEMPTS) return fail({ kind: "unauthorized", message: "too many attempts — request a new code", code: "notifications.tooManyAttempts" });
  if (challenge.tokenHash !== hashToken(`${who.value.id}:${code}`)) {
    await ctx.store.bumpChallengeAttempts(challenge.id); // a wrong code burns an attempt
    return fail({ kind: "unauthorized", message: "invalid or expired code", code: "notifications.badCode" });
  }

  await ctx.store.deleteChallenge(challenge.id);
  await ctx.store.setUserEmailVerifiedAt(who.value.id, now);
  await recordAudit(ctx, "notification.email.verified", who.value.id, {});
  return ok({ ok: true });
}

/** Admin: send a test email to an explicit recipient. */
export async function sendTestEmail(ctx: ServiceContext, to: unknown): Promise<ServiceResult<{ ok: true }>> {
  if (ctx.emailAdapter === undefined) return fail({ kind: "invalid", message: "email delivery is not configured on this server", code: "notifications.emailDisabled" });
  if (typeof to !== "string" || !to.includes("@")) return fail({ kind: "invalid", message: "a recipient address is required" });
  const { renderTestEmail } = await import("./email-templates.js");
  try {
    await ctx.emailAdapter.send(renderTestEmail(to), `test:${clock(ctx)}`);
  } catch (e) {
    return fail({ kind: "invalid", message: `send failed: ${e instanceof Error ? e.message : String(e)}`, code: "notifications.sendFailed" });
  }
  return ok({ ok: true });
}

// --- admin delivery controls + digest settings -------------------------------

/** Mask an email for admin inspection: `a***@host`. */
function maskDestination(ref: string | null): string | null {
  if (ref === null) return null;
  const at = ref.indexOf("@");
  if (at <= 0) return "***";
  return `${ref[0]}***@${ref.slice(at + 1)}`;
}

export interface AdminDeliveryDto {
  id: string;
  notificationId: string;
  channel: string;
  destination: string | null;
  state: string;
  attemptCount: number;
  scheduledAt: number;
  lastAttemptAt: number | null;
  deliveredAt: number | null;
  lastErrorCode: string | null;
  lastError: string | null;
}

/** Admin: inspect deliveries (redacted destination, truncated error). */
export async function listDeliveriesAdmin(ctx: ServiceContext, query: { state?: string; limit?: number }): Promise<ServiceResult<AdminDeliveryDto[]>> {
  const rows = await ctx.store.listNotificationDeliveriesAdmin({ ...(query.state !== undefined ? { state: query.state } : {}), limit: Math.min(Math.max(query.limit ?? 50, 1), 200) });
  return ok(
    rows.map((d) => ({
      id: d.id,
      notificationId: d.notificationId,
      channel: d.channel,
      destination: maskDestination(d.destinationRef),
      state: d.state,
      attemptCount: d.attemptCount,
      scheduledAt: d.scheduledAt,
      lastAttemptAt: d.lastAttemptAt,
      deliveredAt: d.deliveredAt,
      lastErrorCode: d.lastErrorCode,
      lastError: d.lastError === null ? null : d.lastError.slice(0, 200),
    })),
  );
}

/** Admin: re-queue a failed/waiting delivery for an immediate attempt. */
export async function retryDeliveryAdmin(ctx: ServiceContext, id: string): Promise<ServiceResult<{ ok: true }>> {
  const reset = await ctx.store.resetNotificationDelivery(id, clock(ctx));
  if (!reset) return fail({ kind: "conflict", message: "delivery is not in a retryable state", code: "notifications.notRetryable" });
  await recordAudit(ctx, "notification.delivery.retry", id, {});
  return ok({ ok: true });
}

/** Update the caller's digest schedule (timezone + local hour). */
export async function updateMyDigestSettings(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<{ ok: true }>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const b = typeof body === "object" && body !== null ? (body as { timezone?: unknown; digestHour?: unknown }) : {};
  const timezone = b.timezone === null ? null : typeof b.timezone === "string" ? b.timezone : undefined;
  const digestHour = b.digestHour === null ? null : typeof b.digestHour === "number" && Number.isInteger(b.digestHour) && b.digestHour >= 0 && b.digestHour <= 23 ? b.digestHour : undefined;
  if (timezone === undefined && digestHour === undefined) return fail({ kind: "invalid", message: "timezone or digestHour is required" });
  if (typeof timezone === "string") {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      return fail({ kind: "invalid", message: "unknown timezone", code: "notifications.badTimezone" });
    }
  }
  const user = await ctx.store.getUser(who.value.id);
  if (user === null) return fail({ kind: "not_found", message: "user not found" });
  await ctx.store.setUserDigestSettings(who.value.id, timezone !== undefined ? timezone : user.timezone, digestHour !== undefined ? digestHour : user.digestHour);
  return ok({ ok: true });
}
