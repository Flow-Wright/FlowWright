/**
 * MFA account management: enrollment, activation, recovery-code
 * regeneration, disable, step-up, and administrator reset. All factor material is
 * returned at most once and stored encrypted (TOTP secret) or hashed (recovery
 * codes). Every state-changing operation re-authenticates and audits without
 * recording secrets.
 */
import { newId, newSecretToken } from "./ids.js";
import type { MeDto, MfaEnrollDto, MfaRecoveryCodesDto, MfaStatusDto } from "@flowwright/api-contract";
import { parseMfaCodeRequest, parseMfaEnrollRequest, parseMfaReauthRequest, parseMfaResetRequest } from "@flowwright/api-contract";
import type { UserRow } from "@flowwright/runtime";
import { hashToken, toPrincipal, type Principal } from "./auth.js";
import { generateRecoveryCodes, generateTotpSecret, totpUri } from "./mfa.js";
import { policyRequiresMfa, resolveMfaState } from "./mfa-policy.js";
import { encryptSecret } from "./secrets.js";
import { effectiveMfaPolicy } from "./server-config.js";
import { toMe, verifyFactor, verifyPassword } from "./session-auth.js";
import { recordAudit, type ServiceContext, type ServiceError, type ServiceResult } from "./services/index.js";
import { ok, fail } from "./services/index.js";

const ENROLL_TTL_MS = 10 * 60 * 1000;
const badReauth: ServiceError = { kind: "unauthorized", message: "verification failed", code: "auth.mfaReauthFailed" };

/** Resolve a real signed-in user (not the open/token pseudo-principals). */
async function requireUserRow(ctx: ServiceContext, principal: Principal | null): Promise<ServiceResult<UserRow>> {
  if (principal === null || principal.id === "open" || principal.id === "token") return fail({ kind: "unauthorized", message: "login required", code: "auth.loginRequired" });
  // Interactive MFA is browser-session-only; a bearer/API-token caller is refused.
  if (principal.authVia === "bearer") return fail({ kind: "forbidden", message: "MFA endpoints require a browser session", code: "auth.mfaSessionRequired" });
  const user = await ctx.store.getUser(principal.id);
  if (user === null || user.kind !== "human") return fail({ kind: "not_found", message: "user not found" });
  return ok(user);
}

function requireSecretKey(ctx: ServiceContext): ServiceResult<Buffer> {
  if (ctx.secretKey === undefined) return fail({ kind: "conflict", message: "MFA is unavailable (no secret key configured)", code: "auth.mfaUnavailable" });
  return ok(ctx.secretKey);
}

export async function getMfaStatus(ctx: ServiceContext, principal: Principal | null): Promise<ServiceResult<MfaStatusDto>> {
  const who = await requireUserRow(ctx, principal);
  if (!who.ok) return who;
  const user = who.value;
  const method = await ctx.store.getMfaMethod(user.id);
  const enabled = method?.state === "active";
  const policy = await effectiveMfaPolicy(ctx.store, ctx.mfaPolicy ?? "optional");
  const required = await policyRequiresMfa(ctx.store, policy, user);
  return ok({
    enabled,
    ...(enabled ? { kind: "totp" as const, enrolledAt: method?.verifiedAt ?? null } : {}),
    unusedRecoveryCodes: enabled ? await ctx.store.countUnusedRecoveryCodes(user.id) : 0,
    canDisable: enabled && !required,
  });
}

/** Begin enrollment: re-auth with the current password, create a pending method,
 * and return the one-time secret + otpauth URI. */
export async function enrollMfa(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<MfaEnrollDto>> {
  const who = await requireUserRow(ctx, principal);
  if (!who.ok) return who;
  const key = requireSecretKey(ctx);
  if (!key.ok) return key;
  const parsed = parseMfaEnrollRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const user = who.value;
  if (user.passwordHash === null || !verifyPassword(parsed.value.currentPassword, user.passwordHash)) return fail(badReauth);

  const existing = await ctx.store.getMfaMethod(user.id);
  if (existing?.state === "active") return fail({ kind: "conflict", message: "MFA is already enabled", code: "auth.mfaAlreadyEnabled" });

  const now = ctx.now?.() ?? Date.now();
  const secret = generateTotpSecret();
  // Replace any abandoned pending method so a fresh QR is authoritative.
  await ctx.store.deleteMfaMethods(user.id);
  await ctx.store.createMfaMethod({
    id: newId("mfa", 6),
    userId: user.id,
    kind: "totp",
    state: "pending",
    secretEnc: encryptSecret(key.value, secret),
    createdAt: now,
    verifiedAt: null,
    pendingExpiresAt: now + ENROLL_TTL_MS,
    lastUsedCounter: null,
  });
  return ok({ secret, uri: totpUri({ secret, account: user.email ?? user.name, issuer: "FlowWright" }) });
}

/** Confirm enrollment with a TOTP: activate the method, rotate the session token,
 * mark it freshly MFA-verified, and return one-time recovery codes. */
export async function confirmEnroll(ctx: ServiceContext, principal: Principal | null, sessionToken: string | null, body: unknown): Promise<ServiceResult<{ codes: MfaRecoveryCodesDto; newSessionToken: string | null }>> {
  const who = await requireUserRow(ctx, principal);
  if (!who.ok) return who;
  const key = requireSecretKey(ctx);
  if (!key.ok) return key;
  const parsed = parseMfaCodeRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const user = who.value;
  const method = await ctx.store.getMfaMethod(user.id);
  const now = ctx.now?.() ?? Date.now();
  if (method === null || method.state !== "pending" || (method.pendingExpiresAt !== null && method.pendingExpiresAt <= now)) {
    return fail({ kind: "conflict", message: "no pending enrollment", code: "auth.mfaNoPending" });
  }
  const verified = await verifyFactor(ctx, user, method, parsed.value.code, now);
  if (!verified.ok || verified.method !== "password_totp") return fail(badReauth);

  await ctx.store.activateMfaMethod(method.id, now);
  const codes = generateRecoveryCodes();
  await ctx.store.deleteRecoveryCodes(user.id);
  await ctx.store.addRecoveryCodes(user.id, codes.map((c) => c.hash), now);
  await recordAudit(ctx, "user.mfa.enroll", user.id, { name: user.name });

  // Rotate the current session token and mark it freshly verified.
  const newSessionToken = await rotateAssurance(ctx, sessionToken, "password_totp", now);
  return ok({ codes: { codes: codes.map((c) => c.display) }, newSessionToken });
}

/** Regenerate recovery codes: current password + a live factor, invalidating the
 * whole previous set. */
export async function regenerateRecoveryCodes(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<MfaRecoveryCodesDto>> {
  const gate = await reauthWithFactor(ctx, principal, body);
  if (!gate.ok) return gate;
  const { user } = gate.value;
  const now = ctx.now?.() ?? Date.now();
  const codes = generateRecoveryCodes();
  await ctx.store.deleteRecoveryCodes(user.id);
  await ctx.store.addRecoveryCodes(user.id, codes.map((c) => c.hash), now);
  await recordAudit(ctx, "user.mfa.recovery_regenerate", user.id, { name: user.name });
  return ok({ codes: codes.map((c) => c.display) });
}

/** Disable MFA: current password + a live factor, blocked when policy requires MFA
 * for this user. Revokes the user's sessions and challenges. */
export async function disableMfa(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<{ ok: true }>> {
  const gate = await reauthWithFactor(ctx, principal, body);
  if (!gate.ok) return gate;
  const { user } = gate.value;
  const policy = await effectiveMfaPolicy(ctx.store, ctx.mfaPolicy ?? "optional");
  if (await policyRequiresMfa(ctx.store, policy, user)) return fail({ kind: "forbidden", message: "policy requires MFA for this account", code: "auth.mfaRequiredByPolicy" });
  await ctx.store.deleteMfaMethods(user.id);
  await ctx.store.deleteRecoveryCodes(user.id);
  await ctx.store.deleteUserChallenges(user.id);
  await ctx.store.deleteUserSessions(user.id);
  await recordAudit(ctx, "user.mfa.disable", user.id, { name: user.name });
  return ok({ ok: true });
}

/** Step-up: verify a factor for the current session and refresh its MFA assurance
 * in place (rotating the token). Never accepts a password in place of a factor. */
export async function stepUpMfa(ctx: ServiceContext, principal: Principal | null, sessionToken: string | null, body: unknown): Promise<ServiceResult<{ me: MeDto; newSessionToken: string | null }>> {
  const who = await requireUserRow(ctx, principal);
  if (!who.ok) return who;
  const parsed = parseMfaCodeRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const user = who.value;
  const method = await ctx.store.getMfaMethod(user.id);
  if (method?.state !== "active") return fail({ kind: "forbidden", message: "MFA is not enabled", code: "auth.mfaNotEnabled" });
  const now = ctx.now?.() ?? Date.now();
  const verified = await verifyFactor(ctx, user, method, parsed.value.code, now);
  if (!verified.ok) {
    await recordAudit(ctx, "auth.mfa.failure", user.id, { name: user.name, stepUp: true });
    return fail({ kind: "unauthorized", message: "invalid code", code: "auth.mfaInvalid" });
  }
  await recordAudit(ctx, "auth.mfa.step_up", user.id, { name: user.name });
  const newSessionToken = await rotateAssurance(ctx, sessionToken, verified.method, now);
  const policy = await effectiveMfaPolicy(ctx.store, ctx.mfaPolicy ?? "optional");
  const state = await resolveMfaState(ctx.store, policy, user, { authMethod: verified.method, mfaVerifiedAt: now });
  const me = { ...toMe(toPrincipal(user)), mfaEnabled: state.mfaEnabled, mfaRequired: state.mfaRequired, mfaEnrollmentRequired: state.mfaEnrollmentRequired, mfaVerified: true };
  return ok({ me, newSessionToken });
}

/**
 * Administrator reset of another user's MFA. The acting admin needs fresh
 * MFA (enforced by the step-up guard on the route) and cannot target themselves.
 * Removes methods/recovery codes and revokes the target's sessions + challenges.
 */
export async function adminResetMfa(ctx: ServiceContext, actor: Principal | null, targetUserId: string, body: unknown): Promise<ServiceResult<{ ok: true }>> {
  if (actor === null || actor.role !== "admin") return fail({ kind: "forbidden", message: "admin only", code: "auth.adminOnly" });
  if (actor.id === targetUserId) return fail({ kind: "conflict", message: "cannot reset your own MFA", code: "auth.mfaNoSelfReset" });
  const parsed = parseMfaResetRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const target = await ctx.store.getUser(targetUserId);
  if (target === null) return fail({ kind: "not_found", message: "user not found" });
  await ctx.store.deleteMfaMethods(target.id);
  await ctx.store.deleteRecoveryCodes(target.id);
  await ctx.store.deleteUserChallenges(target.id);
  await ctx.store.deleteUserSessions(target.id);
  await recordAudit(ctx, "user.mfa.admin_reset", target.id, { name: target.name, reason: parsed.value.reason });
  return ok({ ok: true });
}

// --- shared helpers ---

/** Re-auth for a sensitive MFA change: current password + a live factor. */
async function reauthWithFactor(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<{ user: UserRow }>> {
  const who = await requireUserRow(ctx, principal);
  if (!who.ok) return who;
  const parsed = parseMfaReauthRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const user = who.value;
  const method = await ctx.store.getMfaMethod(user.id);
  if (method?.state !== "active") return fail({ kind: "forbidden", message: "MFA is not enabled", code: "auth.mfaNotEnabled" });
  if (user.passwordHash === null || !verifyPassword(parsed.value.currentPassword, user.passwordHash)) return fail(badReauth);
  const now = ctx.now?.() ?? Date.now();
  const verified = await verifyFactor(ctx, user, method, parsed.value.code, now);
  if (!verified.ok) return fail(badReauth);
  return ok({ user });
}

/** Rotate the current session's token and stamp fresh MFA assurance. Returns the
 * new plaintext session token (for the rotated cookie), or null when there's no
 * resolvable session. */
async function rotateAssurance(
  ctx: ServiceContext,
  sessionToken: string | null,
  method: "password_totp" | "password_recovery",
  now: number,
): Promise<string | null> {
  if (sessionToken === null) return null;
  const session = await ctx.store.getSessionByTokenHash(hashToken(sessionToken), now);
  if (session === null) return null;
  const newToken = newSecretToken("ffs_", 32, "base64url");
  await ctx.store.refreshSessionAssurance(session.id, method, now, hashToken(newToken));
  return newToken;
}
