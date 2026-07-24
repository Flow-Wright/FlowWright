/**
 * Admin user management as framework-independent services. Mirrors what the
 * `flow user` CLI does, with the product safety rules:
 * tokens are returned once (only the SHA-256 hash is stored), at least one admin
 * must remain, you can't delete your own account, and every change is audited.
 * The Nest `AdminUsersController` (admin-only) and tests both call these.
 */
import { newId, newSecretToken } from "./ids.js";
import { DEFAULT_WORKSPACE_ID } from "@flowwright/runtime";
import type { UserDto, UserTokenDto } from "@flowwright/api-contract";
import {
  parseCreateServiceAccountRequest,
  parseCreateUserRequest,
  parseUpdateUserRequest,
} from "@flowwright/api-contract";
import { hashToken, normalizeRole } from "./auth.js";
import { policyRequiresMfa } from "./mfa-policy.js";
import { effectiveMfaPolicy } from "./server-config.js";
import {
  isUniqueViolation,
  recordAudit,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "./services/index.js";
import { ok, fail } from "./services/index.js";
import { emitNotificationEvent } from "./notifications.js";
import { hashPassword, newTemporaryPassword } from "./session-auth.js";

/** Map a coarse instance role to the equivalent Default-workspace role. Mirrors
 * the migration backfill so the mapping for existing and new users agrees. */
export function defaultWorkspaceRole(
  role: string
): "workspace_admin" | "workspace_member" | "workspace_viewer" {
  return role === "admin"
    ? "workspace_admin"
    : role === "member"
    ? "workspace_member"
    : "workspace_viewer";
}

/** Enroll a newly created user in the Default workspace so single-workspace
 * installs stay lightweight (every user can use Default immediately). No-op if
 * the Default workspace was removed, so this never breaks user creation. */
export async function joinDefaultWorkspace(
  ctx: ServiceContext,
  userId: string,
  role: string,
  createdAt: number
): Promise<void> {
  if ((await ctx.store.getWorkspace(DEFAULT_WORKSPACE_ID)) === null) return;
  await ctx.store.setWorkspaceMember({
    workspaceId: DEFAULT_WORKSPACE_ID,
    userId,
    role: defaultWorkspaceRole(role),
    createdAt,
  });
}

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();
const newToken = (): string => newSecretToken("fw_", 24, "hex");
const adminCount = async (ctx: ServiceContext): Promise<number> =>
  (await ctx.store.listUsers()).filter((u) => u.role === "admin").length;

function toDto(u: {
  id: string;
  name: string;
  role: string;
  createdAt: number;
  passwordHash?: string | null;
  forcePasswordChange?: boolean;
  kind?: "human" | "service";
  email?: string | null;
  workspaceScope?: string | null;
}): UserDto {
  return {
    id: u.id,
    name: u.name,
    role: normalizeRole(u.role),
    createdAt: u.createdAt,
    hasPassword: u.passwordHash !== undefined && u.passwordHash !== null,
    forcePasswordChange: u.forcePasswordChange === true,
    kind: u.kind === "service" ? "service" : "human",
    email: u.email ?? null,
    workspaceScope: u.workspaceScope ?? null,
  };
}

export async function listUsers(ctx: ServiceContext): Promise<UserDto[]> {
  const users = await ctx.store.listUsers();
  const policy = await effectiveMfaPolicy(ctx.store, ctx.mfaPolicy ?? "optional");
  return Promise.all(
    users.map(async (u) => {
      const dto = toDto(u);
      if (u.kind !== "human") return dto;
      const method = await ctx.store.getMfaMethod(u.id);
      return { ...dto, mfaEnabled: method?.state === "active", mfaRequired: await policyRequiresMfa(ctx.store, policy, u) };
    }),
  );
}

/** Create a user and return its one-time token (never stored or re-readable). */
export async function createUser(
  ctx: ServiceContext,
  body: unknown
): Promise<ServiceResult<UserTokenDto>> {
  const parsed = parseCreateUserRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const role = parsed.value.role ?? "member";
  const token = newToken();
  const temporaryPassword = newTemporaryPassword();
  const id = newId("usr", 4);
  try {
    await ctx.store.addUser({
      id,
      name: parsed.value.name,
      tokenHash: hashToken(token),
      passwordHash: hashPassword(temporaryPassword),
      forcePasswordChange: true,
      role,
      createdAt: now(ctx),
    });
  } catch (e) {
    if (isUniqueViolation(e)) return fail({ kind: "conflict", message: "that name is already taken", code: "users.nameTaken" });
    throw e;
  }
  await joinDefaultWorkspace(ctx, id, role, now(ctx));
  await recordAudit(ctx, "user.create", id, { name: parsed.value.name, role });
  return ok({ id, name: parsed.value.name, role, token, temporaryPassword });
}

/**
 * Create a **service account**: a password-less, token-only identity for
 * automation. It can authenticate with its bearer token but can never sign in via
 * the browser (no password), and the token is returned once and never stored.
 */
export async function createServiceAccount(
  ctx: ServiceContext,
  body: unknown
): Promise<ServiceResult<UserTokenDto>> {
  const parsed = parseCreateServiceAccountRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const scope = parsed.value.workspaceScope;
  // A scoped account is confined to one workspace: its coarse role is inert
  // (permissions collapse to workspace:read), so it can never be a global admin.
  if (scope !== undefined && parsed.value.role === "admin") {
    return fail({ kind: "invalid", message: "a workspace-scoped service account cannot be a global admin", code: "users.scopedNotAdmin" });
  }
  if (scope !== undefined && (await ctx.store.getWorkspace(scope)) === null) {
    return fail({ kind: "not_found", message: "workspace not found", code: "workspaces.notFound" });
  }
  const role = scope !== undefined ? "viewer" : parsed.value.role ?? "member";
  const token = newToken();
  const id = newId("usr", 4);
  try {
    await ctx.store.addUser({
      id,
      name: parsed.value.name,
      tokenHash: hashToken(token),
      passwordHash: null,
      forcePasswordChange: false,
      role,
      createdAt: now(ctx),
      kind: "service",
      workspaceScope: scope ?? null,
    });
  } catch (e) {
    if (isUniqueViolation(e)) return fail({ kind: "conflict", message: "that name is already taken", code: "users.nameTaken" });
    throw e;
  }
  if (scope !== undefined) {
    await ctx.store.setWorkspaceMember({ workspaceId: scope, userId: id, role: parsed.value.workspaceRole ?? "workspace_member", createdAt: now(ctx) });
  } else {
    await joinDefaultWorkspace(ctx, id, role, now(ctx));
  }
  await recordAudit(ctx, "user.create", id, {
    name: parsed.value.name,
    role,
    kind: "service",
    ...(scope !== undefined ? { workspaceScope: scope } : {}),
  });
  return ok({ id, name: parsed.value.name, role, token });
}

export async function setUserRole(
  ctx: ServiceContext,
  id: string,
  body: unknown,
  selfId?: string
): Promise<ServiceResult<UserDto>> {
  const parsed = parseUpdateUserRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const user = await ctx.store.getUser(id);
  if (user === null)
    return fail({
      kind: "not_found",
      message: "user not found",
      code: "users.notFound",
    });
  if (selfId !== undefined && id === selfId)
    return fail({
      kind: "conflict",
      message: "cannot change your own role",
      code: "users.cannotChangeOwnRole",
    });
  if (
    user.role === "admin" &&
    parsed.value.role !== "admin" &&
    (await adminCount(ctx)) <= 1
  ) {
    return fail({
      kind: "conflict",
      message: "cannot demote the last admin",
      code: "users.cannotDemoteLastAdmin",
    });
  }
  await ctx.store.setUserRole(id, parsed.value.role);
  await recordAudit(ctx, "user.role", id, { role: parsed.value.role });
  return ok(toDto({ ...user, role: parsed.value.role }));
}

/** Delete a user. Forbidden for your own account or the last remaining admin. */
export async function deleteUser(
  ctx: ServiceContext,
  id: string,
  selfId: string | undefined
): Promise<ServiceResult<{ deleted: boolean }>> {
  const user = await ctx.store.getUser(id);
  if (user === null)
    return fail({
      kind: "not_found",
      message: "user not found",
      code: "users.notFound",
    });
  if (selfId !== undefined && id === selfId)
    return fail({
      kind: "conflict",
      message: "cannot delete your own account",
      code: "users.cannotDeleteOwnAccount",
    });
  if (user.role === "admin" && (await adminCount(ctx)) <= 1)
    return fail({
      kind: "conflict",
      message: "cannot delete the last admin",
      code: "users.cannotDeleteLastAdmin",
    });
  const deleted = await ctx.store.deleteUser(id);
  if (deleted) await recordAudit(ctx, "user.delete", id, { name: user.name });
  return ok({ deleted });
}

/** Rotate a user's token, invalidating the old one. Returns the new token once. */
export async function rotateUserToken(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<UserTokenDto>> {
  const user = await ctx.store.getUser(id);
  if (user === null)
    return fail({
      kind: "not_found",
      message: "user not found",
      code: "users.notFound",
    });
  const token = newToken();
  await ctx.store.setUserTokenHash(id, hashToken(token));
  await recordAudit(ctx, "user.token", id, { name: user.name });
  if (user.kind === "human") {
    const at = ctx.now?.() ?? Date.now();
    await emitNotificationEvent(ctx.store, {
      type: "security.token_created",
      sourceType: "user",
      sourceId: id,
      occurredAt: at,
      dedupeKey: `security.token_created:${id}:${at}`,
      payload: { userId: id, userName: user.name },
    });
  }
  return ok({
    id: user.id,
    name: user.name,
    role: normalizeRole(user.role),
    token,
  });
}
