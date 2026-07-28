/**
 * Workspace services — CRUD + membership with **server-side
 * authorization by workspace membership**. The global permission guard only
 * ensures the caller is authenticated (`workspace:read`) / an instance admin
 * (`workspace:create`); the per-workspace check (is this principal an admin of
 * *this* workspace?) lives here, so a workspace admin can administer their own
 * workspace without touching another, and cross-workspace access is denied by
 * default.
 */
import { newId } from "./ids.js";
import {
  parseCreateWorkspaceRequest,
  parseUpdateWorkspaceRequest,
  parseWorkspaceMemberRequest,
  type AuditEventDto,
  type CredentialDto,
  type MetricsSummaryDto,
  type WorkspaceDto,
  type WorkspaceMemberDto,
  type WorkspaceRole,
  type WorkspaceUsageDto,
  type WorkspaceWithRoleDto,
} from "@flowwright/api-contract";
import type { WorkspaceRow } from "@flowwright/runtime";
import type { Principal } from "./auth.js";
import {
  createCredential,
  deleteCredential,
  listAudit,
  listCredentials,
  recordAudit,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "./services/index.js";
import { ok, fail, fillDailyBuckets } from "./services/index.js";
import { emitNotificationEvent } from "./notifications.js";
import {
  authorizeWorkspaceAction,
  getWorkspaceAccess,
  userActor,
  workspaceCapabilities,
  type WorkspaceAccess,
} from "./workspace-access.js";
import {
  createServiceAccount,
  deleteUser,
  listUsers,
  rotateUserToken,
} from "./users.js";
import type { UserDto, UserTokenDto } from "@flowwright/api-contract";

const clock = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

function toDto(w: WorkspaceRow): WorkspaceDto {
  return {
    id: w.id,
    slug: w.slug,
    name: w.name,
    createdAt: w.createdAt,
    archived: w.archived,
    maxConcurrency: w.maxConcurrency,
    retentionDays: w.retentionDays,
    allowedLabels: w.allowedLabels,
    artifactQuotaBytes: w.artifactQuotaBytes,
  };
}

/** Hide existence of a workspace the caller can't see: a non-member gets 404, not 403. */
function noAccess(): ReturnType<typeof fail> {
  return fail({
    kind: "not_found",
    message: "workspace not found",
    code: "workspaces.notFound",
  });
}

/**
 * Read access to one workspace, for the read-only endpoints below.
 *
 * There used to be a local `roleIn()` here that resolved a membership role
 * directly — and, unlike `getWorkspaceAccess`, never checked `workspaceScope`.
 * A workspace-scoped service account granted membership elsewhere could read
 * that other workspace's identity, members, audit trail, usage and metrics.
 * Every read now goes through the one function that enforces scope; there is no
 * second copy of this check to keep in sync.
 *
 * `getWorkspaceAccess` hides existence with a bare `not_found`, so the
 * `workspaces.notFound` code these routes have always returned is re-attached
 * here. It cannot return `forbidden` — only `authorizeWorkspaceAction` adds
 * that — so collapsing every failure to `noAccess()` loses nothing.
 */
async function readAccess(
  ctx: ServiceContext,
  principal: Principal,
  id: string
): Promise<ServiceResult<WorkspaceAccess>> {
  const access = await getWorkspaceAccess(ctx, userActor(principal), id);
  return access.ok ? access : noAccess();
}

/** A scoped service account belongs to exactly one workspace; a membership row
 * anywhere else would look like access without granting any. */
function scopeConflict(
  user: { workspaceScope?: string | null },
  workspaceId: string
): boolean {
  return user.workspaceScope != null && user.workspaceScope !== workspaceId;
}

/** Workspaces visible to the principal (instance admins: all), each tagged with
 * the principal's effective role. */
export async function listWorkspaces(
  ctx: ServiceContext,
  principal: Principal
): Promise<WorkspaceWithRoleDto[]> {
  let out: WorkspaceWithRoleDto[];
  if (principal.role === "admin") {
    out = (await ctx.store.listWorkspaces()).map((w) => ({
      ...toDto(w),
      role: "instance_admin" as const,
      capabilities: workspaceCapabilities("instance_admin", w.archived),
    }));
  } else {
    const mine = (await ctx.store.listWorkspacesForUser(principal.id)).filter(
      (w) => !scopeConflict(principal, w.id)
    );
    out = [];
    for (const w of mine) {
      const m = await ctx.store.getWorkspaceMember(w.id, principal.id);
      const role = (m?.role as WorkspaceRole | undefined) ?? "workspace_viewer";
      out.push({
        ...toDto(w),
        role,
        capabilities: workspaceCapabilities(role, w.archived),
      });
    }
  }
  await hydrateHubSummaries(ctx, out);
  return out;
}

/** Attach bounded hub-summary fields (doc 34) in one aggregate query per resource.
 * The id list is derived from `out`, which already holds only accessible
 * workspaces, so summaries can't leak inaccessible data. A summary-query failure
 * degrades to basic selection rather than failing the whole list. */
async function hydrateHubSummaries(ctx: ServiceContext, out: WorkspaceWithRoleDto[]): Promise<void> {
  if (out.length === 0) return;
  try {
    const since = (ctx.now?.() ?? Date.now()) - 7 * 86_400_000; // 7d fixed window
    const summaries = await ctx.store.workspaceSummaries(out.map((w) => w.id), since);
    for (const w of out) {
      const s = summaries.get(w.id);
      if (!s) continue;
      w.projectCount = s.projectCount;
      if (s.lastActivityAt !== null) w.lastActivityAt = s.lastActivityAt;
      w.activeRunCount = s.activeCount;
      if (s.failedCount > 0) w.attention = { kind: "failed_runs", count: s.failedCount };
    }
  } catch {
    /* graceful degrade: identity + access data still yields a usable list */
  }
}

export async function getWorkspace(
  ctx: ServiceContext,
  principal: Principal,
  id: string
): Promise<ServiceResult<WorkspaceWithRoleDto>> {
  const access = await readAccess(ctx, principal, id);
  if (!access.ok) return access;
  return ok({
    ...toDto(access.value.workspace),
    role: access.value.role,
    capabilities: access.value.capabilities,
  });
}

/** Create a workspace (instance admins only — gated by `workspace:create`). The
 * creator becomes its first `workspace_admin`. */
export async function createWorkspace(
  ctx: ServiceContext,
  principal: Principal,
  body: unknown
): Promise<ServiceResult<WorkspaceDto>> {
  if (principal.role !== "admin")
    return fail({
      kind: "forbidden",
      message: "instance admin required",
      code: "workspaces.instanceAdminRequired",
    });
  const parsed = parseCreateWorkspaceRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  if ((await ctx.store.getWorkspaceBySlug(parsed.value.slug)) !== null) {
    return fail({
      kind: "conflict",
      message: `workspace slug "${parsed.value.slug}" is taken`,
      code: "workspaces.slugTaken",
      params: { slug: parsed.value.slug },
    });
  }
  const w: WorkspaceRow = {
    id: newId("ws", 5),
    slug: parsed.value.slug,
    name: parsed.value.name,
    createdAt: clock(ctx),
    archived: false,
    maxConcurrency: null,
    retentionDays: null,
    allowedLabels: null,
    artifactQuotaBytes: null,
  };
  await ctx.store.addWorkspace({
    id: w.id,
    slug: w.slug,
    name: w.name,
    createdAt: w.createdAt,
  });
  // The creating admin becomes a workspace_admin so it appears in their list.
  if (principal.id !== "open")
    await ctx.store.setWorkspaceMember({
      workspaceId: w.id,
      userId: principal.id,
      role: "workspace_admin",
      createdAt: w.createdAt,
    });
  await recordAudit(
    ctx,
    "workspace.create",
    w.id,
    { slug: w.slug, name: w.name },
    w.id
  );
  return ok(toDto(w));
}

/** Turn an org/group login into a valid workspace slug (`WORKSPACE_SLUG` shape):
 * lowercase, non-alnum → `-`, collapsed, trimmed, guaranteed leading alnum. */
export function slugifyWorkspace(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  const s = base === "" ? "org" : base;
  return /^[a-z0-9]/.test(s) ? s : `o-${s}`;
}

/**
 * Ensure a workspace exists for a connected org (auto-onboarding). Idempotent:
 * reuses the workspace whose slug matches the org (stable mapping across reconnects),
 * else creates one named after the org. Grants `grantUserId` `workspace_admin` (once)
 * so the connecting admin sees it. Runs as a system actor — `ctx.actor` supplies the
 * audit identity. Returns the workspace row.
 */
export async function ensureWorkspaceForOrg(
  ctx: ServiceContext,
  opts: { orgLogin: string; grantUserId?: string }
): Promise<WorkspaceRow> {
  const slug = slugifyWorkspace(opts.orgLogin);
  let w = await ctx.store.getWorkspaceBySlug(slug);
  if (w === null) {
    const createdAt = clock(ctx);
    const id = newId("ws", 5);
    await ctx.store.addWorkspace({ id, slug, name: opts.orgLogin, createdAt });
    w = {
      id,
      slug,
      name: opts.orgLogin,
      createdAt,
      archived: false,
      maxConcurrency: null,
      retentionDays: null,
      allowedLabels: null,
      artifactQuotaBytes: null,
    };
    await recordAudit(
      ctx,
      "workspace.create",
      id,
      { slug, name: opts.orgLogin, org: opts.orgLogin },
      id
    );
  }
  if (
    opts.grantUserId !== undefined &&
    opts.grantUserId !== "open" &&
    opts.grantUserId !== ""
  ) {
    if ((await ctx.store.getWorkspaceMember(w.id, opts.grantUserId)) === null) {
      await ctx.store.setWorkspaceMember({
        workspaceId: w.id,
        userId: opts.grantUserId,
        role: "workspace_admin",
        createdAt: clock(ctx),
      });
    }
  }
  return w;
}

export async function updateWorkspace(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  body: unknown
): Promise<ServiceResult<WorkspaceDto>> {
  const parsed = parseUpdateWorkspaceRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const changesSettings =
    parsed.value.name !== undefined ||
    parsed.value.maxConcurrency !== undefined ||
    parsed.value.retentionDays !== undefined ||
    parsed.value.allowedLabels !== undefined ||
    parsed.value.artifactQuotaBytes !== undefined;
  const access = await authorizeWorkspaceAction(
    ctx,
    userActor(principal),
    id,
    changesSettings ? "manageSettings" : "archiveWorkspace"
  );
  if (!access.ok) return access;
  const existing = await ctx.store.getWorkspace(id);
  if (existing === null) return noAccess();
  // name + concurrency cap + retention + allowed labels update together (one write).
  const nextName = parsed.value.name ?? existing.name;
  const nextMax =
    parsed.value.maxConcurrency !== undefined
      ? parsed.value.maxConcurrency
      : existing.maxConcurrency;
  const nextRetention =
    parsed.value.retentionDays !== undefined
      ? parsed.value.retentionDays
      : existing.retentionDays;
  const nextLabels =
    parsed.value.allowedLabels !== undefined
      ? parsed.value.allowedLabels?.length
        ? parsed.value.allowedLabels
        : null
      : existing.allowedLabels;
  const nextQuota =
    parsed.value.artifactQuotaBytes !== undefined
      ? parsed.value.artifactQuotaBytes
      : existing.artifactQuotaBytes;
  if (
    parsed.value.name !== undefined ||
    parsed.value.maxConcurrency !== undefined ||
    parsed.value.retentionDays !== undefined ||
    parsed.value.allowedLabels !== undefined ||
    parsed.value.artifactQuotaBytes !== undefined
  ) {
    await ctx.store.updateWorkspace(id, {
      name: nextName,
      maxConcurrency: nextMax,
      retentionDays: nextRetention,
      allowedLabels: nextLabels,
      artifactQuotaBytes: nextQuota,
    });
    await recordAudit(
      ctx,
      "workspace.update",
      id,
      {
        ...(parsed.value.name !== undefined ? { name: parsed.value.name } : {}),
        ...(parsed.value.maxConcurrency !== undefined
          ? { maxConcurrency: parsed.value.maxConcurrency }
          : {}),
        ...(parsed.value.retentionDays !== undefined
          ? { retentionDays: parsed.value.retentionDays }
          : {}),
        ...(parsed.value.allowedLabels !== undefined
          ? { allowedLabels: nextLabels }
          : {}),
        ...(parsed.value.artifactQuotaBytes !== undefined
          ? { artifactQuotaBytes: parsed.value.artifactQuotaBytes }
          : {}),
      },
      id
    );
  }
  if (
    parsed.value.archived !== undefined &&
    parsed.value.archived !== existing.archived
  ) {
    await ctx.store.setWorkspaceArchived(id, parsed.value.archived);
    await recordAudit(
      ctx,
      "workspace.archive",
      id,
      { archived: parsed.value.archived },
      id
    );
  }
  const after = await ctx.store.getWorkspace(id);
  return after === null ? noAccess() : ok(toDto(after));
}

export async function listWorkspaceMembers(
  ctx: ServiceContext,
  principal: Principal,
  id: string
): Promise<ServiceResult<WorkspaceMemberDto[]>> {
  const access = await readAccess(ctx, principal, id);
  if (!access.ok) return access;
  const members = await ctx.store.listWorkspaceMembers(id);
  const out: WorkspaceMemberDto[] = [];
  for (const m of members) {
    const u = await ctx.store.getUser(m.userId);
    out.push({
      workspaceId: m.workspaceId,
      userId: m.userId,
      userName: u?.name ?? m.userId,
      role: m.role as WorkspaceRole,
      createdAt: m.createdAt,
    });
  }
  return ok(out);
}

export async function addWorkspaceMember(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  body: unknown
): Promise<ServiceResult<WorkspaceMemberDto>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    userActor(principal),
    id,
    "manageMembers"
  );
  if (!access.ok) return access;
  const parsed = parseWorkspaceMemberRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const user = await ctx.store.getUser(parsed.value.userId);
  if (user === null)
    return fail({
      kind: "not_found",
      message: "user not found",
      code: "users.notFound",
    });
  if (scopeConflict(user, id))
    return fail({
      kind: "invalid",
      message: "user is scoped to another workspace",
      code: "workspaces.memberScopeConflict",
    });
  await ctx.store.setWorkspaceMember({
    workspaceId: id,
    userId: parsed.value.userId,
    role: parsed.value.role,
    createdAt: clock(ctx),
  });
  await recordAudit(
    ctx,
    "workspace.member.add",
    id,
    { userId: parsed.value.userId, role: parsed.value.role },
    id
  );
  const addedAt = clock(ctx);
  await emitNotificationEvent(ctx.store, {
    type: "workspace.member.added",
    workspaceId: id,
    sourceType: "workspace",
    sourceId: id,
    actorId: principal.id,
    occurredAt: addedAt,
    dedupeKey: `workspace.member.added:${id}:${parsed.value.userId}:${addedAt}`,
    payload: { userId: parsed.value.userId, userName: user.name, role: parsed.value.role, workspaceId: id },
  });
  const m = await ctx.store.getWorkspaceMember(id, parsed.value.userId);
  return ok({
    workspaceId: id,
    userId: parsed.value.userId,
    userName: user.name,
    role: parsed.value.role,
    createdAt: m?.createdAt ?? clock(ctx),
  });
}

export async function setWorkspaceMemberRole(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  userId: string,
  body: unknown
): Promise<ServiceResult<WorkspaceMemberDto>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    userActor(principal),
    id,
    "manageMembers"
  );
  if (!access.ok) return access;
  const parsed = parseWorkspaceMemberRequest({
    userId,
    role: (body as { role?: unknown })?.role,
  });
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const current = await ctx.store.getWorkspaceMember(id, userId);
  if (current === null)
    return fail({
      kind: "not_found",
      message: "member not found",
      code: "workspaces.memberNotFound",
    });
  if (userId === principal.id)
    return fail({
      kind: "conflict",
      message: "cannot change your own role",
      code: "workspaces.cannotChangeOwnRole",
    });
  // Last-admin protection: never demote the final workspace_admin out of admin.
  if (
    current.role === "workspace_admin" &&
    parsed.value.role !== "workspace_admin" &&
    (await countAdmins(ctx, id)) <= 1
  ) {
    return fail({
      kind: "conflict",
      message: "cannot demote the last workspace admin",
      code: "workspaces.cannotDemoteLastAdmin",
    });
  }
  await ctx.store.setWorkspaceMember({
    workspaceId: id,
    userId,
    role: parsed.value.role,
    createdAt: current.createdAt,
  });
  await recordAudit(
    ctx,
    "workspace.member.update",
    id,
    { userId, role: parsed.value.role },
    id
  );
  const u = await ctx.store.getUser(userId);
  const roleChangedAt = clock(ctx);
  await emitNotificationEvent(ctx.store, {
    type: "workspace.member.role_changed",
    workspaceId: id,
    sourceType: "workspace",
    sourceId: id,
    actorId: principal.id,
    occurredAt: roleChangedAt,
    dedupeKey: `workspace.member.role_changed:${id}:${userId}:${roleChangedAt}`,
    payload: { userId, userName: u?.name ?? userId, role: parsed.value.role, workspaceId: id },
  });
  return ok({
    workspaceId: id,
    userId,
    userName: u?.name ?? userId,
    role: parsed.value.role,
    createdAt: current.createdAt,
  });
}

export async function removeWorkspaceMember(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  userId: string
): Promise<ServiceResult<{ removed: boolean }>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    userActor(principal),
    id,
    "manageMembers"
  );
  if (!access.ok) return access;
  const current = await ctx.store.getWorkspaceMember(id, userId);
  if (current === null)
    return fail({
      kind: "not_found",
      message: "member not found",
      code: "workspaces.memberNotFound",
    });
  if (userId === principal.id)
    return fail({
      kind: "conflict",
      message: "cannot remove yourself from a workspace",
      code: "workspaces.cannotRemoveSelf",
    });
  if (current.role === "workspace_admin" && (await countAdmins(ctx, id)) <= 1) {
    return fail({
      kind: "conflict",
      message: "cannot remove the last workspace admin",
      code: "workspaces.cannotRemoveLastAdmin",
    });
  }
  await ctx.store.removeWorkspaceMember(id, userId);
  await recordAudit(ctx, "workspace.member.remove", id, { userId }, id);
  return ok({ removed: true });
}

/** Service accounts confined to this workspace. A workspace admin manages these
 * without instance-admin rights — the scoped account can only ever reach this one
 * workspace (its permissions collapse to `workspace:read`). */
export async function listWorkspaceServiceAccounts(
  ctx: ServiceContext,
  principal: Principal,
  id: string
): Promise<ServiceResult<UserDto[]>> {
  const access = await authorizeWorkspaceAction(ctx, userActor(principal), id, "manageMembers");
  if (!access.ok) return access;
  const users = await listUsers(ctx);
  return ok(users.filter((u) => u.kind === "service" && u.workspaceScope === id));
}

export async function createWorkspaceServiceAccount(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  body: unknown
): Promise<ServiceResult<UserTokenDto>> {
  const access = await authorizeWorkspaceAction(ctx, userActor(principal), id, "manageMembers");
  if (!access.ok) return access;
  const req = typeof body === "object" && body !== null ? body : {};
  // Force the scope to this workspace — a workspace admin can only mint accounts
  // confined to their own workspace, never global ones.
  return createServiceAccount(ctx, { ...req, workspaceScope: id });
}

/** Verify a user is a service account confined to `workspaceId` before a workspace
 * admin rotates/deletes it — existence-hiding 404 otherwise. */
async function requireScopedServiceAccount(
  ctx: ServiceContext,
  principal: Principal,
  workspaceId: string,
  userId: string
): Promise<ServiceResult<true>> {
  const access = await authorizeWorkspaceAction(ctx, userActor(principal), workspaceId, "manageMembers");
  if (!access.ok) return access;
  const user = await ctx.store.getUser(userId);
  if (user === null || user.kind !== "service" || user.workspaceScope !== workspaceId) {
    return fail({ kind: "not_found", message: "service account not found", code: "users.notFound" });
  }
  return ok(true);
}

export async function rotateWorkspaceServiceAccountToken(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  userId: string
): Promise<ServiceResult<UserTokenDto>> {
  const guard = await requireScopedServiceAccount(ctx, principal, id, userId);
  if (!guard.ok) return guard;
  return rotateUserToken(ctx, userId);
}

export async function deleteWorkspaceServiceAccount(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  userId: string
): Promise<ServiceResult<{ deleted: boolean }>> {
  const guard = await requireScopedServiceAccount(ctx, principal, id, userId);
  if (!guard.ok) return guard;
  return deleteUser(ctx, userId, principal.id);
}

async function countAdmins(
  ctx: ServiceContext,
  workspaceId: string
): Promise<number> {
  return (await ctx.store.listWorkspaceMembers(workspaceId)).filter(
    (m) => m.role === "workspace_admin"
  ).length;
}

// --- Workspace credentials ---
//
// A workspace admin manages *their* workspace's credentials without needing the
// instance-wide `credential:write` permission: these routes are gated only by
// authentication (`workspace:read`) and authorized here by workspace role. They
// reuse the credential services with the scope pinned to this workspace, so all
// the encryption/audit/validation rules still apply.

export async function listWorkspaceCredentials(
  ctx: ServiceContext,
  principal: Principal,
  id: string
): Promise<ServiceResult<CredentialDto[]>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    userActor(principal),
    id,
    "manageCredentials"
  );
  if (!access.ok) return access;
  return listCredentials(ctx, { scopeKind: "workspace", scopeRef: id });
}

export async function createWorkspaceCredential(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  body: unknown
): Promise<ServiceResult<CredentialDto>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    userActor(principal),
    id,
    "manageCredentials"
  );
  if (!access.ok) return access;
  // Pin the scope to this workspace regardless of what the body claims.
  const withScope =
    typeof body === "object" && body !== null
      ? {
          ...(body as Record<string, unknown>),
          scope: { kind: "workspace", workspaceId: id },
        }
      : body;
  return createCredential(ctx, withScope);
}

export async function deleteWorkspaceCredential(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  credentialId: string
): Promise<ServiceResult<{ deleted: boolean }>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    userActor(principal),
    id,
    "manageCredentials"
  );
  if (!access.ok) return access;
  // Only credentials owned by this workspace are deletable here — never another scope.
  const cred = await ctx.store.getCredential(credentialId);
  if (cred === null || cred.scopeKind !== "workspace" || cred.scopeRef !== id)
    return fail({ kind: "not_found", message: "credential not found" });
  return deleteCredential(ctx, credentialId);
}

/** Audit records carrying this workspace's id — its own lifecycle, membership,
 * project, run and credential events. Instance-scoped rows (auth, users, config,
 * workers) have no workspace and never appear here. Any member can read it;
 * pages backwards by `seq` like the instance-wide trail. */
export async function listWorkspaceAudit(
  ctx: ServiceContext,
  principal: Principal,
  id: string,
  opts?: { limit?: number; before?: number }
): Promise<ServiceResult<AuditEventDto[]>> {
  const access = await readAccess(ctx, principal, id);
  if (!access.ok) return access;
  return ok(
    await listAudit(ctx, {
      workspaceId: id,
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts?.before !== undefined ? { before: opts.before } : {}),
    })
  );
}

/** Operator usage/storage summary for a workspace: run counts + artifact
 * bytes. Readable by any member. */
export async function getWorkspaceUsage(
  ctx: ServiceContext,
  principal: Principal,
  id: string
): Promise<ServiceResult<WorkspaceUsageDto>> {
  const access = await readAccess(ctx, principal, id);
  if (!access.ok) return access;
  const usage = await ctx.store.workspaceUsage(id);
  const runsTotal = Object.values(usage.runsByStatus).reduce(
    (a, b) => a + b,
    0
  );
  return ok({
    workspaceId: id,
    runsTotal,
    runsByStatus: usage.runsByStatus,
    artifactBytes: usage.artifactBytes,
  });
}

const METRICS_WINDOW_DAYS = 7;
const METRICS_DAY_MS = 24 * 60 * 60 * 1000;

/** Run-health summary for one workspace: success rate, avg/p95 duration
 * over a 7-day window plus 24h volume — the workspace analogue of the instance
 * dashboard metrics. Readable by any member. */
export async function workspaceMetricsSummary(
  ctx: ServiceContext,
  principal: Principal,
  id: string
): Promise<ServiceResult<MetricsSummaryDto>> {
  const access = await readAccess(ctx, principal, id);
  if (!access.ok) return access;
  const nowMs = clock(ctx);
  const window = await ctx.store.summarizeRunsForWorkspaces(
    nowMs - METRICS_WINDOW_DAYS * METRICS_DAY_MS,
    [id]
  );
  const day = await ctx.store.summarizeRunsForWorkspaces(
    nowMs - METRICS_DAY_MS,
    [id]
  );
  const daily = await ctx.store.summarizeRunsDailyForWorkspaces(
    nowMs - 2 * METRICS_WINDOW_DAYS * METRICS_DAY_MS,
    [id]
  );
  const decided = window.success + window.failed;
  return ok({
    windowDays: METRICS_WINDOW_DAYS,
    successRate:
      decided > 0 ? Math.round((window.success / decided) * 100) : null,
    avgDurationMs: window.avgDurationMs,
    p95DurationMs: window.p95DurationMs,
    runs24h: day.total,
    total: window.total,
    daily: fillDailyBuckets(daily, nowMs, 2 * METRICS_WINDOW_DAYS),
  });
}
