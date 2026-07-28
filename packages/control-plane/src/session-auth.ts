import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { newId, newSecretToken } from "./ids.js";
import type { MeDto, UserTokenDto } from "@flowwright/api-contract";
import { parseChangePasswordRequest, parseLoginRequest, parseMfaCodeRequest, parseRegisterRequest, parseSetupRequest, parseUpdateProfileRequest } from "@flowwright/api-contract";
import { DEFAULT_WORKSPACE_ID, type IdentityRepository, type UserRow } from "@flowwright/runtime";
import { DEFAULT_SESSION_COOKIE, firstRunAdmin, hashToken, normalizeRole, permissionsFor, toPrincipal, type Principal } from "./auth.js";
import { policyRequiresMfa, resolveMfaState } from "./mfa-policy.js";
import { effectiveAuthMode, effectiveMfaPolicy, effectiveRegistrationMode } from "./server-config.js";
import { hashRecoveryCode, normalizeRecoveryCode, verifyTotp } from "./mfa.js";
import { decryptSecret } from "./secrets.js";
import { isUniqueViolation, recordAudit, type ServiceContext, type ServiceError, type ServiceResult } from "./services/index.js";
import { ok, fail } from "./services/index.js";
import { emitNotificationEvent } from "./notifications.js";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_CHALLENGE_ATTEMPTS = 5;
/** Cookie carrying the opaque login challenge; scoped to the MFA endpoints. */
export const CHALLENGE_COOKIE = "fw_mfa";
const CHALLENGE_PATH = "/api/auth/mfa";

// A real scrypt hash of a throwaway secret. `login` verifies against this when the
// user (or its password) is missing, so the unknown-user and wrong-password paths
// both run exactly one scrypt — no timing oracle to enumerate usernames.
const DUMMY_PASSWORD_HASH = hashPassword(randomBytes(32).toString("hex"));

/** Audit context for the sign-in routes. They run before a principal exists, so
 * `ctx.actor` is unset and every row would otherwise read "anonymous" — which
 * makes an actor filter useless on exactly the events an auditor looks for.
 * Once the account is identified, attribute the row to it. */
const by = (ctx: ServiceContext, name: string): ServiceContext => ({ ...ctx, actor: name });

export interface LoginResult {
  me: MeDto;
  cookie: string;
}

/** Outcome of a password step. `authenticated`/`enrollment_required` carry a
 * session cookie; `mfa_required` carries the short-lived challenge cookie and NO
 * session — a password alone never yields authority when MFA is required. */
export type LoginOutcome =
  | { kind: "authenticated"; me: MeDto; cookie: string }
  | { kind: "mfa_required"; expiresAt: number; cookie: string }
  | { kind: "enrollment_required"; me: MeDto; cookie: string };

/** A password step that mints a session outright — never `mfa_required` (that path
 * has no session). Login's no-MFA tail and registration both produce this. */
export type PasswordSessionOutcome = Extract<LoginOutcome, { kind: "authenticated" | "enrollment_required" }>;

/** Cookie attributes that vary per request — `Secure` only over TLS. */
export interface CookieOptions {
  secure?: boolean;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [kind, salt, expected] = stored.split("$");
  if (kind !== "scrypt" || !salt || !expected) return false;
  const actual = Buffer.from(scryptSync(password, salt, 64).toString("hex"));
  const want = Buffer.from(expected);
  return actual.length === want.length && timingSafeEqual(actual, want);
}

export function newTemporaryPassword(): string {
  return randomBytes(18).toString("base64url");
}

export async function login(ctx: ServiceContext, body: unknown, opts: CookieOptions = {}): Promise<ServiceResult<LoginOutcome>> {
  const parsed = parseLoginRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  // The identifier is a username or a login email — try both.
  const id = parsed.value.name.trim();
  const user = (await ctx.store.getUserByName(id)) ?? (await ctx.store.getUserByEmail(id));
  // Always run one scrypt (against a dummy hash when the user/password is absent)
  // so the response time can't distinguish "no such user" from "wrong password".
  const passwordOk = verifyPassword(parsed.value.password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
  if (user === null || user.passwordHash === null || !passwordOk) {
    return fail({ kind: "unauthorized", message: "invalid username or password", code: "auth.invalidCredentials" });
  }
  const now = ctx.now?.() ?? Date.now();
  await ctx.store.deleteExpiredSessions(now);

  // If the user has an active second factor, the password step only creates a
  // short-lived challenge — no session, no principal.
  const method = await ctx.store.getMfaMethod(user.id);
  if (method?.state === "active") {
    const challengeToken = newSecretToken("ffc_", 32, "base64url");
    await ctx.store.createLoginChallenge({
      id: newId("chal", 6),
      userId: user.id,
      tokenHash: hashToken(challengeToken),
      kind: "login_mfa",
      createdAt: now,
      expiresAt: now + CHALLENGE_TTL_MS,
      failedAttempts: 0,
    });
    await recordAudit(by(ctx, user.name), "auth.mfa.challenge", user.id, { name: user.name });
    return ok({ kind: "mfa_required", expiresAt: now + CHALLENGE_TTL_MS, cookie: challengeCookie(challengeToken, now + CHALLENGE_TTL_MS, opts.secure === true) });
  }

  // No active MFA: mint a normal (or enrollment-restricted) password session.
  const outcome = await startPasswordSession(ctx, user, now, opts);
  await recordAudit(by(ctx, user.name), "auth.login", user.id, { name: user.name });
  return ok(outcome);
}

/**
 * Mint a password session for a user with no active second factor, applying the
 * effective MFA policy: a covered-but-unenrolled user gets an enrollment-restricted
 * session that can only reach enrollment, everyone else a normal session. Shared by
 * {@link login} and {@link register}; the caller records the appropriate audit event.
 */
async function startPasswordSession(ctx: ServiceContext, user: UserRow, now: number, opts: CookieOptions): Promise<PasswordSessionOutcome> {
  const policy = await effectiveMfaPolicy(ctx.store, ctx.mfaPolicy ?? "optional");
  const enrollmentRequired = await policyRequiresMfa(ctx.store, policy, user);
  const token = newSecretToken("ffs_", 32, "base64url");
  await ctx.store.addSession({
    id: newId("sess", 6),
    userId: user.id,
    tokenHash: hashToken(token),
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
    authMethod: "password",
    authenticatedAt: now,
    mfaVerifiedAt: null,
    mfaEnrollmentRequired: enrollmentRequired,
  });
  const me = { ...toMe(toPrincipal(user)), mfaEnabled: false, mfaRequired: enrollmentRequired, mfaEnrollmentRequired: enrollmentRequired, mfaVerified: false };
  const cookie = sessionCookie(token, now + SESSION_TTL_MS, opts.secure === true);
  return enrollmentRequired ? { kind: "enrollment_required", me, cookie } : { kind: "authenticated", me, cookie };
}

/**
 * Self-service registration: create a local human `member`, enroll it in
 * the Default workspace, and sign it straight in — all authority is server-assigned,
 * never taken from the anonymous request. Closed by default; rejected on an
 * auth-disabled instance or before first-run setup completes. Reuses the same
 * password/session/MFA machinery as login, so a covered account lands on the
 * enrollment-restricted path with no policy-bypass window.
 */
export async function register(ctx: ServiceContext, body: unknown, opts: CookieOptions = {}): Promise<ServiceResult<PasswordSessionOutcome>> {
  // Gate before parsing so a closed/disabled instance reveals nothing about input.
  const authMode = await effectiveAuthMode(ctx.store, ctx.authMode ?? "required");
  const mode = await effectiveRegistrationMode(ctx.store, ctx.registrationMode ?? "closed");
  if (authMode === "disabled" || mode !== "open") {
    return fail({ kind: "forbidden", message: "registration is closed", code: "auth.registrationClosed" });
  }
  // A second account would invalidate the sole-bootstrap-admin setup predicate.
  if ((await firstRunAdmin(ctx.store)) !== null) {
    return fail({ kind: "conflict", message: "first-run setup is incomplete", code: "auth.setupRequired" });
  }
  const parsed = parseRegisterRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const username = parsed.value.username.trim();
  const email = parsed.value.email === undefined || parsed.value.email === null || parsed.value.email.trim() === "" ? null : parsed.value.email.trim();

  // One generic conflict for username OR email — never distinguish them, never
  // confirm whether a given identifier already exists (no enumeration oracle).
  const unavailable: ServiceError = { kind: "conflict", message: "that username or email is unavailable", code: "auth.registrationUnavailable" };
  if ((await ctx.store.getUserByName(username)) !== null) return fail(unavailable);
  if (email !== null && (await ctx.store.getUserByEmail(email)) !== null) return fail(unavailable);

  const now = ctx.now?.() ?? Date.now();
  await ctx.store.deleteExpiredSessions(now);
  const id = newId("usr", 4);
  // The schema requires a token hash; generate a strong value and discard the
  // plaintext (registration never returns a usable token — the profile flow issues one).
  const tokenHash = hashToken(newSecretToken("fw_", 24, "hex"));
  try {
    await ctx.store.addUser({ id, name: username, tokenHash, passwordHash: hashPassword(parsed.value.password), forcePasswordChange: false, role: "member", createdAt: now, kind: "human", email });
  } catch (e) {
    // Translate a concurrent case-insensitive duplicate (the DB unique index) into
    // the same generic conflict a precheck would produce.
    if (isUniqueViolation(e)) return fail(unavailable);
    throw e;
  }
  // Fixed member → workspace_member. A partial state (user without membership) is
  // the doc's own "Default absent → empty-workspace" fallback, never elevated authority.
  const hasDefault = (await ctx.store.getWorkspace(DEFAULT_WORKSPACE_ID)) !== null;
  if (hasDefault) await ctx.store.setWorkspaceMember({ workspaceId: DEFAULT_WORKSPACE_ID, userId: id, role: "workspace_member", createdAt: now });

  const user = (await ctx.store.getUser(id)) ?? ({ id, name: username, role: "member", tokenHash, passwordHash: null, forcePasswordChange: false, createdAt: now, email, kind: "human", locale: null, workspaceScope: null, emailVerifiedAt: null, timezone: null, digestHour: null } as UserRow);
  const outcome = await startPasswordSession(ctx, user, now, opts);
  await recordAudit(by(ctx, username), "user.self_register", id, { name: username, role: "member", workspace: hasDefault ? DEFAULT_WORKSPACE_ID : null });
  return ok(outcome);
}

/**
 * Complete MFA after the password step: atomically consume the challenge,
 * verify a TOTP or recovery code, and only then create the normal session. Errors
 * are generic — they never reveal whether the challenge, TOTP, or recovery code was
 * the problem. Returns the `MeDto` plus the session cookie (and a cleared challenge
 * cookie) on success.
 */
export async function completeMfa(
  ctx: ServiceContext,
  challengeToken: string | null,
  body: unknown,
  opts: CookieOptions = {},
): Promise<ServiceResult<{ me: MeDto; cookie: string; clearChallenge: string }>> {
  const parsed = parseMfaCodeRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const genericFail: ServiceError = { kind: "unauthorized", message: "invalid code", code: "auth.mfaInvalid" };
  if (challengeToken === null) return fail(genericFail);
  const now = ctx.now?.() ?? Date.now();
  const challenge = await ctx.store.getLoginChallenge(hashToken(challengeToken), now);
  if (challenge === null) return fail(genericFail);
  if (challenge.failedAttempts >= MAX_CHALLENGE_ATTEMPTS) {
    await ctx.store.deleteChallenge(challenge.id);
    return fail(genericFail);
  }
  const user = await ctx.store.getUser(challenge.userId);
  const method = user !== null ? await ctx.store.getMfaMethod(user.id) : null;
  if (user === null || method?.state !== "active") return fail(genericFail);

  const verified = await verifyFactor(ctx, user, method, parsed.value.code, now);
  if (!verified.ok) {
    const attempts = await ctx.store.bumpChallengeAttempts(challenge.id);
    if (attempts >= MAX_CHALLENGE_ATTEMPTS) await ctx.store.deleteChallenge(challenge.id);
    await recordAudit(by(ctx, user.name), "auth.mfa.failure", user.id, { name: user.name });
    return fail(genericFail);
  }

  // Success: consume the challenge and mint the real session.
  await ctx.store.deleteChallenge(challenge.id);
  const token = newSecretToken("ffs_", 32, "base64url");
  await ctx.store.addSession({
    id: newId("sess", 6),
    userId: user.id,
    tokenHash: hashToken(token),
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
    authMethod: verified.method,
    authenticatedAt: now,
    mfaVerifiedAt: now,
    mfaEnrollmentRequired: false,
  });
  await recordAudit(by(ctx, user.name), verified.method === "password_recovery" ? "auth.mfa.recovery_used" : "auth.mfa.success", user.id, { name: user.name });
  const policy = await effectiveMfaPolicy(ctx.store, ctx.mfaPolicy ?? "optional");
  const state = await resolveMfaState(ctx.store, policy, user, { authMethod: verified.method, mfaVerifiedAt: now });
  const me = { ...toMe(toPrincipal(user)), mfaEnabled: state.mfaEnabled, mfaRequired: state.mfaRequired, mfaEnrollmentRequired: state.mfaEnrollmentRequired, mfaVerified: true };
  return ok({ me, cookie: sessionCookie(token, now + SESSION_TTL_MS, opts.secure === true), clearChallenge: clearChallengeCookie(opts.secure === true) });
}

/**
 * Verify a submitted factor as either a TOTP (advancing the counter, which rejects
 * replay) or a single-use recovery code. Shared by login completion and step-up.
 * Returns the auth method that succeeded.
 */
export async function verifyFactor(
  ctx: ServiceContext,
  user: UserRow,
  method: { id: string; secretEnc: string; lastUsedCounter: number | null },
  code: string,
  now: number,
): Promise<{ ok: true; method: "password_totp" | "password_recovery" } | { ok: false }> {
  const trimmed = code.trim();
  if (/^\d{6}$/.test(trimmed) && ctx.secretKey !== undefined) {
    let secret: string;
    try {
      secret = decryptSecret(ctx.secretKey, method.secretEnc);
    } catch {
      return { ok: false };
    }
    const counter = verifyTotp(secret, trimmed, { now, lastCounter: method.lastUsedCounter });
    if (counter !== null && (await ctx.store.advanceTotpCounter(method.id, counter))) return { ok: true, method: "password_totp" };
    return { ok: false };
  }
  // Otherwise treat it as a recovery code (single-use, atomically consumed).
  if (await ctx.store.consumeRecoveryCode(user.id, hashRecoveryCode(normalizeRecoveryCode(trimmed)), now)) {
    return { ok: true, method: "password_recovery" };
  }
  return { ok: false };
}

/**
 * Step 1 of onboarding: check the temporary password without committing anything, so
 * the wizard can fail fast before the operator fills out the account form. Same gates
 * as `completeSetup`; purely a read (no mutation, no session).
 */
export async function verifySetupPassword(ctx: ServiceContext, body: unknown): Promise<ServiceResult<{ ok: true }>> {
  const tempPassword = typeof body === "object" && body !== null ? (body as { tempPassword?: unknown }).tempPassword : undefined;
  if (typeof tempPassword !== "string" || tempPassword === "") return fail({ kind: "invalid", message: "the setup password is required" });
  const admin = await firstRunAdmin(ctx.store);
  if (admin === null || admin.passwordHash === null) return fail({ kind: "conflict", message: "setup has already been completed" });
  if (!verifyPassword(tempPassword, admin.passwordHash)) return fail({ kind: "unauthorized", message: "the setup password is incorrect" });
  return ok({ ok: true });
}

/**
 * First-run onboarding: claim the bootstrap admin. Gated by the same first-run
 * predicate the SPA sees (`firstRunAdmin`) plus knowledge of the temporary password,
 * so no anonymous admin claim is possible. Sets the real username/email/password,
 * clears `forcePasswordChange`, and signs the operator straight in (unlike
 * `changePassword`, it keeps the new session rather than ending all sessions).
 */
export async function completeSetup(ctx: ServiceContext, body: unknown, opts: CookieOptions = {}): Promise<ServiceResult<LoginResult>> {
  const parsed = parseSetupRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const admin = await firstRunAdmin(ctx.store);
  if (admin === null || admin.passwordHash === null) return fail({ kind: "conflict", message: "setup has already been completed" });
  if (!verifyPassword(parsed.value.tempPassword, admin.passwordHash)) {
    return fail({ kind: "unauthorized", message: "the setup password is incorrect" });
  }

  const { username, email, password } = parsed.value;
  if (username !== admin.name) {
    const clash = await ctx.store.getUserByName(username);
    if (clash !== null && clash.id !== admin.id) return fail({ kind: "conflict", message: "that name is already taken" });
    try {
      await ctx.store.setUserName(admin.id, username);
    } catch (e) {
      if (isUniqueViolation(e)) return fail({ kind: "conflict", message: "that name is already taken" });
      throw e;
    }
  }
  const normalizedEmail = email === undefined || email === null || email.trim() === "" ? null : email.trim();
  if (normalizedEmail !== null) {
    const clash = await ctx.store.getUserByEmail(normalizedEmail);
    if (clash !== null && clash.id !== admin.id) return fail({ kind: "conflict", message: "that email is already in use" });
  }
  await ctx.store.setUserEmail(admin.id, normalizedEmail);
  await ctx.store.setUserPassword(admin.id, hashPassword(password), false);

  const now = ctx.now?.() ?? Date.now();
  await ctx.store.deleteExpiredSessions(now);
  const token = newSecretToken("ffs_", 32, "base64url");
  await ctx.store.addSession({
    id: newId("sess", 6),
    userId: admin.id,
    tokenHash: hashToken(token),
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  });
  const updated = (await ctx.store.getUser(admin.id)) ?? { ...admin, name: username, email: normalizedEmail, forcePasswordChange: false };
  await recordAudit(by(ctx, username), "auth.setup", admin.id, { name: username });
  return ok({ me: toMe(toPrincipal(updated)), cookie: sessionCookie(token, now + SESSION_TTL_MS, opts.secure === true) });
}

export async function logout(ctx: ServiceContext, sessionToken: string | null, principal: Principal | null, opts: CookieOptions = {}): Promise<ServiceResult<{ ok: true; cookie: string }>> {
  if (sessionToken !== null) await ctx.store.deleteSessionByTokenHash(hashToken(sessionToken));
  if (principal !== null && principal.id !== "open") await recordAudit(ctx, "auth.logout", principal.id, { name: principal.name });
  return ok({ ok: true, cookie: clearSessionCookie(opts.secure === true) });
}

export async function changePassword(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<MeDto>> {
  if (principal === null || principal.id === "open" || principal.id === "token") return fail({ kind: "unauthorized", message: "login required", code: "auth.loginRequired" });
  const parsed = parseChangePasswordRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const user = await ctx.store.getUser(principal.id);
  if (user === null || user.passwordHash === null) return fail({ kind: "not_found", message: "user not found" });
  if (!user.forcePasswordChange && !verifyPassword(parsed.value.currentPassword ?? "", user.passwordHash)) {
    return fail({ kind: "unauthorized", message: "current password is incorrect" });
  }
  await ctx.store.setUserPassword(user.id, hashPassword(parsed.value.password), false);
  await ctx.store.deleteUserSessions(user.id);
  await ctx.store.deleteUserChallenges(user.id); // A password change invalidates every live login challenge.
  await recordAudit(ctx, "user.password", user.id, { name: user.name });
  const changedAt = ctx.now?.() ?? Date.now();
  await emitNotificationEvent(ctx.store, {
    type: "security.password_changed",
    sourceType: "user",
    sourceId: user.id,
    actorId: user.id,
    occurredAt: changedAt,
    dedupeKey: `security.password_changed:${user.id}:${changedAt}`,
    payload: { userId: user.id, userName: user.name },
  });
  return ok(toMe(toPrincipal({ ...user, forcePasswordChange: false })));
}

const newToken = (): string => newSecretToken("fw_", 24, "hex");
const adminCount = async (ctx: ServiceContext): Promise<number> => (await ctx.store.listUsers()).filter((u) => u.role === "admin").length;

/** Require a real signed-in user (not the open-server implicit admin or a shared token). */
function requireUser(principal: Principal | null): ServiceResult<Principal> {
  if (principal === null || principal.id === "open" || principal.id === "token") return fail({ kind: "unauthorized", message: "login required", code: "auth.loginRequired" });
  return ok(principal);
}

/** Self-service profile update: rename and/or set-or-clear the login email, each
 * unique (case-insensitive). Returns the refreshed `MeDto`. */
export async function updateProfile(ctx: ServiceContext, principal: Principal | null, body: unknown): Promise<ServiceResult<MeDto>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const parsed = parseUpdateProfileRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const user = await ctx.store.getUser(who.value.id);
  if (user === null) return fail({ kind: "not_found", message: "user not found" });

  const { name, email, locale, timezone } = parsed.value;
  if (typeof timezone === "string") {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      return fail({ kind: "invalid", message: "unknown timezone", code: "profile.badTimezone" });
    }
  }
  if (name !== undefined && name !== user.name) {
    const clash = await ctx.store.getUserByName(name);
    if (clash !== null && clash.id !== user.id) return fail({ kind: "conflict", message: "that name is already taken", code: "profile.nameTaken" });
    try {
      await ctx.store.setUserName(user.id, name);
    } catch (e) {
      if (isUniqueViolation(e)) return fail({ kind: "conflict", message: "that name is already taken", code: "profile.nameTaken" });
      throw e;
    }
  }
  if (email !== undefined) {
    const normalized = email === null || email.trim() === "" ? null : email.trim();
    if (normalized !== null) {
      const clash = await ctx.store.getUserByEmail(normalized);
      if (clash !== null && clash.id !== user.id) return fail({ kind: "conflict", message: "that email is already in use", code: "profile.emailTaken" });
    }
    await ctx.store.setUserEmail(user.id, normalized);
    if (normalized !== user.email) {
      const emailChangedAt = ctx.now?.() ?? Date.now();
      await emitNotificationEvent(ctx.store, {
        type: "security.email_changed",
        sourceType: "user",
        sourceId: user.id,
        actorId: user.id,
        occurredAt: emailChangedAt,
        dedupeKey: `security.email_changed:${user.id}:${emailChangedAt}`,
        payload: { userId: user.id, userName: user.name },
      });
    }
  }
  if (locale !== undefined) await ctx.store.setUserLocale(user.id, locale);
  // Reuse the digest-settings setter (writes timezone + digest_hour); pass the
  // current digestHour so the display-timezone change doesn't clobber it.
  if (timezone !== undefined) await ctx.store.setUserDigestSettings(user.id, timezone, user.digestHour);
  await recordAudit(ctx, "profile.update", user.id, { name: name ?? user.name, ...(email !== undefined ? { emailSet: email !== null && email !== "" } : {}), ...(locale !== undefined ? { locale } : {}), ...(timezone !== undefined ? { timezone } : {}) });
  const updated = await ctx.store.getUser(user.id);
  return ok(toMe(toPrincipal(updated ?? user)));
}

/** Generate a fresh personal API token (invalidating the old one). Returned once. */
export async function rotateOwnToken(ctx: ServiceContext, principal: Principal | null): Promise<ServiceResult<UserTokenDto>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const user = await ctx.store.getUser(who.value.id);
  if (user === null) return fail({ kind: "not_found", message: "user not found" });
  const token = newToken();
  await ctx.store.setUserTokenHash(user.id, hashToken(token));
  await recordAudit(ctx, "user.token", user.id, { name: user.name, self: true });
  const rotatedAt = ctx.now?.() ?? Date.now();
  await emitNotificationEvent(ctx.store, {
    type: "security.token_created",
    sourceType: "user",
    sourceId: user.id,
    actorId: user.id,
    occurredAt: rotatedAt,
    dedupeKey: `security.token_created:${user.id}:${rotatedAt}`,
    payload: { userId: user.id, userName: user.name },
  });
  return ok({ id: user.id, name: user.name, role: normalizeRole(user.role), token });
}

/** Delete your own account (and end the session). Blocked for the last admin so a
 * server can't be left with no way back in. */
export async function deleteOwnAccount(ctx: ServiceContext, principal: Principal | null, opts: CookieOptions = {}): Promise<ServiceResult<{ ok: true; cookie: string }>> {
  const who = requireUser(principal);
  if (!who.ok) return who;
  const user = await ctx.store.getUser(who.value.id);
  if (user === null) return fail({ kind: "not_found", message: "user not found" });
  if (user.role === "admin" && (await adminCount(ctx)) <= 1) return fail({ kind: "conflict", message: "cannot delete the last admin" });
  await ctx.store.deleteUserSessions(user.id);
  await ctx.store.deleteUser(user.id);
  await recordAudit(ctx, "user.delete", user.id, { name: user.name, self: true });
  return ok({ ok: true, cookie: clearSessionCookie(opts.secure === true) });
}

export function sessionCookieValue(cookieHeader: string | undefined, name = DEFAULT_SESSION_COOKIE): string | null {
  if (typeof cookieHeader !== "string") return null;
  for (const part of cookieHeader.split(";")) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (rawKey === name) return decodeURIComponent(rawValue.join("="));
  }
  return null;
}

export function toMe(principal: Principal): MeDto {
  return {
    authenticated: true,
    open: false,
    id: principal.id,
    name: principal.name,
    role: principal.role,
    permissions: [...permissionsFor(principal)],
    ...(principal.forcePasswordChange !== undefined ? { forcePasswordChange: principal.forcePasswordChange } : {}),
    ...(principal.email !== undefined ? { email: principal.email } : {}),
    ...(principal.locale !== undefined ? { locale: principal.locale } : {}),
    ...(principal.timezone !== undefined ? { timezone: principal.timezone } : {}),
  };
}

/** Build a session cookie for a (re)issued token with a fresh 7-day expiry — used
 * when a route rotates the session token (MFA activation / step-up). */
export function issueSessionCookie(token: string, secure: boolean, now: number = Date.now()): string {
  return sessionCookie(token, now + SESSION_TTL_MS, secure);
}

function sessionCookie(token: string, expiresAt: number, secure: boolean): string {
  return `${DEFAULT_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Expires=${new Date(expiresAt).toUTCString()}`;
}

function clearSessionCookie(secure: boolean): string {
  return `${DEFAULT_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Max-Age=0`;
}

/** The login-challenge cookie — scoped to the MFA completion endpoints so it is
 * never sent to ordinary routes. */
function challengeCookie(token: string, expiresAt: number, secure: boolean): string {
  return `${CHALLENGE_COOKIE}=${encodeURIComponent(token)}; Path=${CHALLENGE_PATH}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Expires=${new Date(expiresAt).toUTCString()}`;
}

export function clearChallengeCookie(secure: boolean): string {
  return `${CHALLENGE_COOKIE}=; Path=${CHALLENGE_PATH}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Max-Age=0`;
}
