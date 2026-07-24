/**
 * Identity & authorization for the control plane. A request carries a bearer
 * token; we resolve it to a {@link Principal} and check its role against what an
 * endpoint requires.
 *
 * Tokens are never stored in plaintext — `flow user add` persists only the
 * SHA-256 hash (see./users-cli in the CLI), and authentication hashes the
 * presented token before looking it up.
 *
 * On a configured server, API reads and mutations require an authenticated
 * principal. In open mode every caller resolves to an implicit admin.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { IdentityRepository, MfaRepository, UserRow, WorkspaceRepository } from "@flowwright/runtime";
import { type MeDto, type MfaPolicy, type Permission, permissionsForRole } from "@flowwright/api-contract";
import type { UiLocale } from "@flowwright/api-contract";
import { resolveMfaState } from "./mfa-policy.js";

export type Role = "admin" | "member" | "viewer";
export type { Permission };

export interface Principal {
  id: string;
  name: string;
  role: Role;
  forcePasswordChange?: boolean;
  /** Login email, when the user has set one. */
  email?: string;
  locale?: UiLocale | null;
  timezone?: string | null;
  // MFA. Present only for session principals (bearer tokens don't
  // participate in interactive MFA). Resolved live per request.
  mfaEnabled?: boolean;
  mfaRequired?: boolean;
  /** This session must enroll before ordinary routes are allowed. */
  mfaEnrollmentRequired?: boolean;
  /** When this session last verified a second factor (epoch ms), for step-up. */
  mfaVerifiedAt?: number | null;
  /** How the caller authenticated. Interactive MFA is session-only. */
  authVia?: "session" | "bearer";
  /** Set on a workspace-scoped service account: the one workspace it is confined
   * to. Its effective permissions collapse to `workspace:read`, so membership in
   * that single workspace is the only access it has. */
  workspaceScope?: string | null;
}

export type AuthMode = "required" | "disabled";

/**
 * The seam every auth mode resolves through. Token, session-cookie, and future
 * OIDC providers all implement this single `authenticate`, so route handlers and
 * guards only depend on the resolved principal.
 */
export interface AuthProvider {
  authenticate(req: IncomingMessage): Promise<Principal | null>;
  /** Whether any identity is configured. When false the server is open. Async
   * because the effective mode can come from a per-request store read. */
  configured(): Promise<boolean>;
}

/** Wrap the current bearer-token behavior behind {@link AuthProvider}. */
export function createTokenAuthProvider(cfg: AuthConfig): AuthProvider {
  return {
    authenticate: (req) => authenticate(req, cfg),
    configured: () => authConfigured(cfg),
  };
}

export interface AuthConfig {
  store: IdentityRepository & MfaRepository & WorkspaceRepository;
  /** `required` (the default) enforces auth — a server with no identity is closed,
   * not open (the daemon bootstraps a first admin). `disabled` leaves all routes
   * open (every caller is an implicit admin) and is the only insecure mode.
   *
   * A thunk makes the mode *dynamic*: the host passes `() => effectiveAuthMode(...)`
   * so an admin can toggle enforcement at runtime (a persisted override wins over
   * the boot mode) and `configured` reflects it on the very next request. */
  mode?: AuthMode | (() => AuthMode | Promise<AuthMode>);
  sessionCookieName?: string;
  /** Effective MFA policy resolver. A thunk so a runtime override is
   * reflected per request, matching `mode`. Absent → `optional` (no MFA). */
  mfaPolicy?: () => MfaPolicy | Promise<MfaPolicy>;
}

export const DEFAULT_SESSION_COOKIE = "fw_session";

const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2 };

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Is auth enforced? Secure by default: only the explicit `disabled` mode leaves the
 * server open (every caller an implicit admin). In `required` mode — the default,
 * applied even when no token/users exist yet — the server is closed; the daemon
 * bootstraps a first admin so it never silently runs open.
 */
export async function authConfigured(cfg: AuthConfig): Promise<boolean> {
  const mode = typeof cfg.mode === "function" ? await cfg.mode() : cfg.mode;
  return mode !== "disabled";
}

/** Resolve the caller, or null if the token is missing/unknown. */
export async function authenticate(req: IncomingMessage, cfg: AuthConfig): Promise<Principal | null> {
  const bearer = bearerToken(req);
  if (bearer !== null) {
    // Bearer tokens (API tokens, service accounts) never participate in interactive
    // Resolve MFA with no enrolled state.
    const user = await cfg.store.getUserByTokenHash(hashToken(bearer));
    if (user !== null) return { ...toPrincipal(user), authVia: "bearer" };
  }
  const session = cookieValue(req, cfg.sessionCookieName ?? DEFAULT_SESSION_COOKIE);
  if (session === null) return null;
  const now = Date.now();
  const tokenHash = hashToken(session);
  const user = await cfg.store.getUserBySessionTokenHash(tokenHash, now);
  if (user === null) return null;
  const principal = toPrincipal(user);
  // Resolve MFA state for the session so the guards can gate enrollment/step-up.
  const policy = cfg.mfaPolicy ? await cfg.mfaPolicy() : "optional";
  const sessionRow = await cfg.store.getSessionByTokenHash(tokenHash, now);
  const state = await resolveMfaState(cfg.store, policy, user, sessionRow);
  return { ...principal, authVia: "session", mfaEnabled: state.mfaEnabled, mfaRequired: state.mfaRequired, mfaEnrollmentRequired: state.mfaEnrollmentRequired, mfaVerifiedAt: sessionRow?.mfaVerifiedAt ?? null };
}

/** Map a stored user row to a request Principal (null email → omitted). */
export function toPrincipal(user: { id: string; name: string; role: string; forcePasswordChange: boolean; email?: string | null; locale?: UiLocale | null; timezone?: string | null; workspaceScope?: string | null }): Principal {
  return {
    id: user.id,
    name: user.name,
    role: normalizeRole(user.role),
    forcePasswordChange: user.forcePasswordChange,
    ...(user.email ? { email: user.email } : {}),
    ...(user.locale !== undefined ? { locale: user.locale } : {}),
    ...(user.timezone !== undefined ? { timezone: user.timezone } : {}),
    ...(user.workspaceScope != null ? { workspaceScope: user.workspaceScope } : {}),
  };
}

export function hasRole(principal: Principal, required: Role): boolean {
  return RANK[principal.role] >= RANK[required];
}

/** Effective global permissions of a workspace-scoped service account: just enough
 * to reach the `workspace:read`-gated routes, where workspace membership then
 * confines it to its one workspace. Every other (global/admin) route is denied. */
export const SCOPED_SERVICE_PERMISSIONS: readonly Permission[] = ["workspace:read"];

/** The principal's effective permission set (the role→permission matrix). A
 * workspace-scoped account collapses to {@link SCOPED_SERVICE_PERMISSIONS}
 * regardless of its coarse role — this one branch is what makes scoping hard. */
export function permissionsFor(principal: Principal): readonly Permission[] {
  if (principal.workspaceScope != null) return SCOPED_SERVICE_PERMISSIONS;
  return permissionsForRole(principal.role);
}

/** The single authorization decision: does this principal hold `permission`? */
export function authorize(principal: Principal, permission: Permission): boolean {
  return permissionsFor(principal).includes(permission);
}

/**
 * Resolve the `/api/me` response as a framework-independent application service.
 * Returns the DTO and the HTTP status; the Nest `MeController` calls this so
 * identity resolution lives in one place. An open
 * server (no identity configured) reports the caller as an implicit admin.
 */
export async function resolveMe(req: IncomingMessage, auth: AuthProvider, store?: IdentityRepository): Promise<{ status: number; body: MeDto | { error: string } }> {
  if (!(await auth.configured())) {
    const principal: Principal = { id: "open", name: "open", role: "admin" };
    return { status: 200, body: { authenticated: false, open: true, role: "admin", permissions: [...permissionsFor(principal)] } };
  }
  const principal = await auth.authenticate(req);
  if (principal === null) {
    // On an untouched first-run instance, report `setupRequired` (200) rather than a
    // bare 401 so the SPA can route to the onboarding wizard instead of the login page.
    if (store !== undefined && (await firstRunAdmin(store)) !== null) {
      return { status: 200, body: { authenticated: false, open: false, role: "viewer", permissions: [], setupRequired: true } };
    }
    return { status: 401, body: { error: "unauthorized" } };
  }
  return {
    status: 200,
    body: {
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
      ...mfaMeFields(principal),
    },
  };
}

/** The MFA fields of a `MeDto`, derived from a resolved session principal. */
export function mfaMeFields(principal: Principal): Pick<MeDto, "mfaEnabled" | "mfaRequired" | "mfaEnrollmentRequired" | "mfaVerified"> {
  return {
    ...(principal.mfaEnabled !== undefined ? { mfaEnabled: principal.mfaEnabled } : {}),
    ...(principal.mfaRequired !== undefined ? { mfaRequired: principal.mfaRequired } : {}),
    ...(principal.mfaEnrollmentRequired !== undefined ? { mfaEnrollmentRequired: principal.mfaEnrollmentRequired } : {}),
    ...(principal.mfaVerifiedAt !== undefined ? { mfaVerified: principal.mfaVerifiedAt != null } : {}),
  };
}

/**
 * The untouched bootstrap admin — the sole user, an admin, still carrying its
 * temporary password (`forcePasswordChange`). Returns null once setup has run or
 * any other user exists. This is the single "first-run / needs setup" predicate,
 * shared by `resolveMe` (to signal the SPA) and `completeSetup` (to gate the claim).
 */
export async function firstRunAdmin(store: IdentityRepository): Promise<UserRow | null> {
  if ((await store.countUsers()) !== 1) return null;
  const [user] = await store.listUsers();
  if (user === undefined || user.role !== "admin" || user.forcePasswordChange !== true) return null;
  return user;
}

export function normalizeRole(role: string): Role {
  return role === "admin" || role === "member" || role === "viewer" ? role : "viewer";
}

function bearerToken(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (typeof h !== "string" || !h.startsWith("Bearer ")) return null;
  const t = h.slice("Bearer ".length).trim();
  return t.length > 0 ? t : null;
}

function cookieValue(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (rawKey === name) {
      const value = rawValue.join("=");
      return value.length > 0 ? decodeURIComponent(value) : null;
    }
  }
  return null;
}
