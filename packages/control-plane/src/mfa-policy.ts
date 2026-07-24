/**
 * MFA policy evaluation. Server-side, role-and-membership based — the
 * UI never decides who must enroll. `optional` covers no one; `required_privileged`
 * covers instance admins and active workspace admins; `required_all` covers every
 * human. Service accounts are always excluded (they never use interactive MFA).
 */
import type { MfaRepository, UserRow, WorkspaceRepository } from "@flowwright/runtime";
import type { MfaPolicy } from "@flowwright/api-contract";

type PolicyStore = Pick<WorkspaceRepository, "listWorkspacesForUser" | "getWorkspaceMember">;

/** A privileged user: an instance admin, or a `workspace_admin` in at
 * least one active (non-archived) workspace. */
export async function isPrivilegedUser(store: PolicyStore, user: Pick<UserRow, "id" | "role">): Promise<boolean> {
  if (user.role === "admin") return true;
  for (const ws of await store.listWorkspacesForUser(user.id)) {
    if (ws.archived) continue;
    const member = await store.getWorkspaceMember(ws.id, user.id);
    if (member?.role === "workspace_admin") return true;
  }
  return false;
}

/** Whether `policy` requires this human user to have MFA. Service accounts are
 * always excluded (they never use interactive MFA). */
export async function policyRequiresMfa(store: PolicyStore, policy: MfaPolicy, user: Pick<UserRow, "id" | "role" | "kind">): Promise<boolean> {
  if (policy === "optional" || user.kind !== "human") return false;
  if (policy === "required_all") return true;
  return isPrivilegedUser(store, user); // required_privileged
}

/** Minimal session assurance the ME/guard resolution reads. */
export interface MfaSessionAssurance {
  authMethod?: "password" | "password_totp" | "password_recovery";
  mfaVerifiedAt?: number | null;
}

export interface MfaState {
  /** The user has an active TOTP method. */
  mfaEnabled: boolean;
  /** Current policy covers this user. */
  mfaRequired: boolean;
  /** This session must enroll before ordinary use (covered but not enrolled). */
  mfaEnrollmentRequired: boolean;
  /** This session completed MFA (a factor was verified). */
  mfaVerified: boolean;
}

/** Resolve a user + session's MFA state given the already-effective policy. Used
 * by `/api/me`, the login response, and the guards. */
export async function resolveMfaState(
  store: PolicyStore & Pick<MfaRepository, "getMfaMethod">,
  policy: MfaPolicy,
  user: Pick<UserRow, "id" | "role" | "kind">,
  session?: MfaSessionAssurance | null,
): Promise<MfaState> {
  const method = await store.getMfaMethod(user.id);
  const mfaEnabled = method?.state === "active";
  const mfaRequired = await policyRequiresMfa(store, policy, user);
  return {
    mfaEnabled,
    mfaRequired,
    // Covered but unenrolled → restricted. Computed live so a role/policy change
    // takes effect on the next request without mutating stored sessions.
    mfaEnrollmentRequired: mfaRequired && !mfaEnabled,
    mfaVerified: session?.mfaVerifiedAt != null,
  };
}

/** Whether a session's MFA is fresh enough for a step-up-gated mutation. */
export const STEP_UP_WINDOW_MS = 10 * 60 * 1000;
export function isStepUpFresh(session: MfaSessionAssurance | null | undefined, now: number): boolean {
  return session?.mfaVerifiedAt != null && now - session.mfaVerifiedAt <= STEP_UP_WINDOW_MS;
}

/** Enrolled vs total human accounts, for the security page (admin-only). */
export async function countMfaEnrollment(store: { listUsers(): Promise<UserRow[]> } & Pick<MfaRepository, "getMfaMethod">): Promise<{ mfaHumans: number; mfaEnrolled: number }> {
  const humans = (await store.listUsers()).filter((u) => u.kind === "human");
  let enrolled = 0;
  for (const u of humans) {
    const method = await store.getMfaMethod(u.id);
    if (method?.state === "active") enrolled++;
  }
  return { mfaHumans: humans.length, mfaEnrolled: enrolled };
}
