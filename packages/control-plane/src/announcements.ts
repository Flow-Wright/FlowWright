/**
 * Instance-wide announcement banners. Admins author rich-text messages, stored as
 * HTML (optionally scheduled and dismissible), that render to every signed-in user. This
 * service stops at storage + safe administration; rendering is the web app's job
 * and access control is enforced by the controller's permission guards.
 */
import type { AnnouncementDto, Role } from "@flowwright/api-contract";
import { parseAnnouncementCreateRequest, parseAnnouncementUpdateRequest } from "@flowwright/api-contract";
import type { AnnouncementRow } from "@flowwright/runtime";
import { recordAudit, type ServiceContext, type ServiceResult } from "./services/index.js";
import { ok, invalid, notFound } from "./services/index.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

// The row is already API-safe (no secrets); narrow targetRoles to the Role union.
function toDto(row: AnnouncementRow): AnnouncementDto {
  return { ...row, targetRoles: row.targetRoles as Role[] };
}

export async function listAnnouncements(ctx: ServiceContext): Promise<ServiceResult<AnnouncementDto[]>> {
  return ok((await ctx.store.listAnnouncements()).map(toDto));
}

/** Enabled announcements inside their schedule window, filtered to those targeting
 * `role` (or targeting everyone) — the signed-in-user banner read. */
export async function listActiveAnnouncements(ctx: ServiceContext, role: Role): Promise<ServiceResult<AnnouncementDto[]>> {
  const active = (await ctx.store.listActiveAnnouncements(now(ctx))).filter(
    (a) => a.targetRoles.length === 0 || a.targetRoles.includes(role),
  );
  return ok(active.map(toDto));
}

export async function createAnnouncement(ctx: ServiceContext, body: unknown): Promise<ServiceResult<AnnouncementDto>> {
  const parsed = parseAnnouncementCreateRequest(body);
  if (!parsed.ok) return invalid(parsed.error.error);
  const req = parsed.value;
  const at = now(ctx);
  const actor = ctx.actor ?? "anonymous";
  const row: AnnouncementRow = {
    id: ctx.genId(),
    title: req.title ?? null,
    body: req.body,
    level: req.level,
    enabled: req.enabled,
    dismissible: req.dismissible,
    priority: req.priority,
    targetRoles: req.targetRoles,
    startsAt: req.startsAt ?? null,
    endsAt: req.endsAt ?? null,
    createdAt: at,
    updatedAt: at,
    createdBy: actor,
    updatedBy: actor,
  };
  await ctx.store.insertAnnouncement(row);
  await recordAudit(ctx, "announcement.create", row.id, { level: row.level, enabled: row.enabled });
  return ok(toDto(row));
}

/** Order-insensitive comparison — the editor round-trips the role list. */
function sameRoles(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

export async function updateAnnouncement(ctx: ServiceContext, id: string, body: unknown): Promise<ServiceResult<AnnouncementDto>> {
  const parsed = parseAnnouncementUpdateRequest(body);
  if (!parsed.ok) return invalid(parsed.error.error);
  const req = parsed.value;
  const current = await ctx.store.getAnnouncement(id);
  if (current === null) return notFound("announcement not found");

  // Only fields whose value actually differs. `updatedAt` is the dismissal key
  // (see AnnouncementBanners), so bumping it on every PATCH meant opening a
  // banner in the editor and saving it untouched re-showed it instance-wide to
  // everyone who had dismissed it.
  const changed = {
    ...(req.title !== undefined && req.title !== current.title ? { title: req.title } : {}),
    ...(req.body !== undefined && req.body !== current.body ? { body: req.body } : {}),
    ...(req.level !== undefined && req.level !== current.level ? { level: req.level } : {}),
    ...(req.enabled !== undefined && req.enabled !== current.enabled ? { enabled: req.enabled } : {}),
    ...(req.dismissible !== undefined && req.dismissible !== current.dismissible ? { dismissible: req.dismissible } : {}),
    ...(req.priority !== undefined && req.priority !== current.priority ? { priority: req.priority } : {}),
    ...(req.targetRoles !== undefined && !sameRoles(req.targetRoles, current.targetRoles) ? { targetRoles: req.targetRoles } : {}),
    ...(req.startsAt !== undefined && req.startsAt !== current.startsAt ? { startsAt: req.startsAt } : {}),
    ...(req.endsAt !== undefined && req.endsAt !== current.endsAt ? { endsAt: req.endsAt } : {}),
  };
  if (Object.keys(changed).length === 0) return ok(toDto(current));

  const updated = await ctx.store.updateAnnouncement(id, {
    ...changed,
    updatedAt: now(ctx),
    updatedBy: ctx.actor ?? "anonymous",
  });
  if (updated === null) return notFound("announcement not found");
  await recordAudit(ctx, "announcement.update", id, { level: updated.level, enabled: updated.enabled });
  return ok(toDto(updated));
}

export async function deleteAnnouncement(ctx: ServiceContext, id: string): Promise<ServiceResult<{ deleted: boolean }>> {
  const deleted = await ctx.store.deleteAnnouncement(id);
  if (!deleted) return notFound("announcement not found");
  await recordAudit(ctx, "announcement.delete", id);
  return ok({ deleted });
}
