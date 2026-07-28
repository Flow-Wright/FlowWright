/**
 * Workspace notification-channel administration. Channels are
 * DB-backed and admin-managed (workspace `manageSettings`); the webhook URL is
 * write-only — encrypted at rest and never returned by any read.
 */
import { CHANNEL_DELIVERABLE_EVENTS } from "./notifications.js";
import { renderWebhookPayload, sendWebhook } from "./notifications-webhook.js";
import { encryptSecret } from "./secrets.js";
import { recordAudit, type ServiceContext, type ServiceError, type ServiceResult } from "./services/index.js";
import { ok, fail } from "./services/index.js";
import { authorizeWorkspaceAction, userActor } from "./workspace-access.js";
import type { Principal } from "./auth.js";
import type { NotificationChannelRow, NotificationEventRow } from "@flowwright/runtime";

const clock = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

export interface NotificationChannelDto {
  id: string;
  name: string;
  format: "generic" | "slack" | "teams";
  events: string[];
  enabled: boolean;
  createdAt: number;
  lastDeliveryAt: number | null;
  lastError: string | null;
}

const FORMATS = new Set(["generic", "slack", "teams"]);

function toDto(c: NotificationChannelRow): NotificationChannelDto {
  // The URL never leaves the server — not even masked.
  return { id: c.id, name: c.name, format: c.format, events: c.events, enabled: c.enabled, createdAt: c.createdAt, lastDeliveryAt: c.lastDeliveryAt, lastError: c.lastError };
}

interface ChannelInput {
  name?: unknown;
  format?: unknown;
  url?: unknown;
  events?: unknown;
  enabled?: unknown;
}

function parseChannelInput(body: unknown): ServiceResult<{ name?: string; format?: "generic" | "slack" | "teams"; url?: string; events?: string[]; enabled?: boolean }> {
  if (typeof body !== "object" || body === null) return fail({ kind: "invalid", message: "body must be a JSON object" });
  const b = body as ChannelInput;
  const out: { name?: string; format?: "generic" | "slack" | "teams"; url?: string; events?: string[]; enabled?: boolean } = {};
  if (b.name !== undefined) {
    if (typeof b.name !== "string" || b.name.trim() === "" || b.name.length > 100) return fail({ kind: "invalid", message: "name must be a non-empty string" });
    out.name = b.name.trim();
  }
  if (b.format !== undefined) {
    if (typeof b.format !== "string" || !FORMATS.has(b.format)) return fail({ kind: "invalid", message: "format must be generic, slack, or teams" });
    out.format = b.format as "generic" | "slack" | "teams";
  }
  if (b.url !== undefined) {
    if (typeof b.url !== "string" || !/^https?:\/\/\S+$/.test(b.url) || b.url.length > 2000) return fail({ kind: "invalid", message: "url must be an http(s) URL" });
    out.url = b.url;
  }
  if (b.events !== undefined) {
    if (!Array.isArray(b.events) || b.events.length > 20 || !b.events.every((e) => typeof e === "string" && CHANNEL_DELIVERABLE_EVENTS.includes(e))) {
      return fail({ kind: "invalid", message: `events must be a list of channel-deliverable event types (${CHANNEL_DELIVERABLE_EVENTS.join(", ")})` });
    }
    out.events = b.events as string[];
  }
  if (b.enabled !== undefined) {
    if (typeof b.enabled !== "boolean") return fail({ kind: "invalid", message: "enabled must be a boolean" });
    out.enabled = b.enabled;
  }
  return ok(out);
}

async function authorize(ctx: ServiceContext, principal: Principal, workspaceId: string): Promise<ServiceResult<unknown>> {
  return authorizeWorkspaceAction(ctx, userActor(principal), workspaceId, "manageSettings");
}

export async function listWorkspaceNotificationChannels(ctx: ServiceContext, principal: Principal, workspaceId: string): Promise<ServiceResult<NotificationChannelDto[]>> {
  const access = await authorize(ctx, principal, workspaceId);
  if (!access.ok) return access;
  return ok((await ctx.store.listNotificationChannels(workspaceId)).map(toDto));
}

export async function createWorkspaceNotificationChannel(ctx: ServiceContext, principal: Principal, workspaceId: string, body: unknown): Promise<ServiceResult<NotificationChannelDto>> {
  const access = await authorize(ctx, principal, workspaceId);
  if (!access.ok) return access;
  if (ctx.secretKey === undefined) return fail({ kind: "invalid", message: "server has no secret key; channels are unavailable" });
  const parsed = parseChannelInput(body);
  if (!parsed.ok) return parsed;
  const { name, format, url, events, enabled } = parsed.value;
  if (name === undefined || url === undefined) return fail({ kind: "invalid", message: "name and url are required" });
  const row: NotificationChannelRow = {
    id: ctx.genId(),
    workspaceId,
    name,
    format: format ?? "generic",
    urlEnc: encryptSecret(ctx.secretKey, url),
    events: events ?? [],
    enabled: enabled ?? true,
    createdAt: clock(ctx),
    lastDeliveryAt: null,
    lastError: null,
  };
  await ctx.store.insertNotificationChannel(row);
  await recordAudit(ctx, "notification.channel.create", row.id, { name, format: row.format }, workspaceId);
  return ok(toDto(row));
}

export async function updateWorkspaceNotificationChannel(ctx: ServiceContext, principal: Principal, workspaceId: string, channelId: string, body: unknown): Promise<ServiceResult<NotificationChannelDto>> {
  const access = await authorize(ctx, principal, workspaceId);
  if (!access.ok) return access;
  const existing = await ctx.store.getNotificationChannel(channelId);
  if (existing === null || existing.workspaceId !== workspaceId) return fail({ kind: "not_found", message: "channel not found" });
  const parsed = parseChannelInput(body);
  if (!parsed.ok) return parsed;
  const { name, format, url, events, enabled } = parsed.value;
  if (url !== undefined && ctx.secretKey === undefined) return fail({ kind: "invalid", message: "server has no secret key" });
  await ctx.store.updateNotificationChannel(channelId, {
    ...(name !== undefined ? { name } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(url !== undefined ? { urlEnc: encryptSecret(ctx.secretKey!, url) } : {}),
    ...(events !== undefined ? { events } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  });
  await recordAudit(ctx, "notification.channel.update", channelId, { ...(url !== undefined ? { urlRotated: true } : {}) }, workspaceId);
  const updated = await ctx.store.getNotificationChannel(channelId);
  return ok(toDto(updated!));
}

export async function deleteWorkspaceNotificationChannel(ctx: ServiceContext, principal: Principal, workspaceId: string, channelId: string): Promise<ServiceResult<{ ok: true }>> {
  const access = await authorize(ctx, principal, workspaceId);
  if (!access.ok) return access;
  const existing = await ctx.store.getNotificationChannel(channelId);
  if (existing === null || existing.workspaceId !== workspaceId) return fail({ kind: "not_found", message: "channel not found" });
  await ctx.store.deleteNotificationChannel(channelId);
  await recordAudit(ctx, "notification.channel.delete", channelId, { name: existing.name }, workspaceId);
  return ok({ ok: true });
}

/** Send a fixed test payload to the channel, synchronously. */
export async function testWorkspaceNotificationChannel(ctx: ServiceContext, principal: Principal, workspaceId: string, channelId: string): Promise<ServiceResult<{ ok: true }>> {
  const access = await authorize(ctx, principal, workspaceId);
  if (!access.ok) return access;
  if (ctx.webhookSender === undefined || ctx.secretKey === undefined) return fail({ kind: "invalid", message: "webhook sending is not available on this server", code: "notifications.channelsDisabled" });
  const channel = await ctx.store.getNotificationChannel(channelId);
  if (channel === null || channel.workspaceId !== workspaceId) return fail({ kind: "not_found", message: "channel not found" });
  const testEvent: NotificationEventRow = {
    id: "test",
    workspaceId,
    projectId: null,
    eventType: "run.failed",
    category: "run",
    severity: "info",
    kind: "informational",
    sourceType: "test",
    sourceId: "test",
    actorId: principal.id,
    occurredAt: clock(ctx),
    dedupeKey: "test",
    payload: { runId: "test", pipeline: "test", note: "FlowWright channel test" },
    processedAt: null,
    processingAttempts: 0,
    lastError: null,
  };
  try {
    await sendWebhook({ fetch: ctx.webhookSender.fetch, secretKey: ctx.secretKey }, channel, renderWebhookPayload(channel.format, testEvent, { externalBaseUrl: ctx.externalBaseUrl ?? "" }));
  } catch (e) {
    await ctx.store.recordNotificationChannelOutcome(channelId, { at: clock(ctx), error: e instanceof Error ? e.message : String(e) });
    return fail({ kind: "invalid", message: `test send failed: ${e instanceof Error ? e.message : String(e)}`, code: "notifications.testFailed" });
  }
  await ctx.store.recordNotificationChannelOutcome(channelId, { at: clock(ctx), error: null });
  await recordAudit(ctx, "notification.channel.test", channelId, {}, workspaceId);
  return ok({ ok: true });
}
