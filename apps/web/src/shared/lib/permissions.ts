/**
 * Frontend permission model. The server already resolves the caller's effective
 * permissions onto `MeDto.permissions`, so the UI just reads them — it never
 * re-derives authorization from the role name. `can()`
 * drives role-aware controls (a visible, disabled action with an explanation
 * beats silently hiding it). An open server is treated as admin (every
 * permission), paired elsewhere with a strong insecure-mode warning.
 */
import type { MeDto, Permission } from "@flowwright/api-contract";

export function can(me: MeDto | undefined, permission: Permission): boolean {
  if (me === undefined) return false;
  if (me.open) return true; // open server → implicit admin
  return me.permissions.includes(permission);
}

/** A short, user-facing reason a control is disabled, for tooltips/hints. */
export function permissionHint(me: MeDto | undefined, permission: Permission): string | undefined {
  if (can(me, permission)) return undefined;
  if (me === undefined || !me.authenticated) return "Sign in to perform this action.";
  return `Your role (${me.role}) cannot ${permission.replace(":", " ")}.`;
}
