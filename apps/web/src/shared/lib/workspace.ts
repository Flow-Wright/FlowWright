/** Per-principal workspace navigation preferences (last-opened, pinned, recents).
 * The route is the active context and the server stays the authorization
 * boundary — these only choose a default and never grant access. Scoping the
 * store by principal id stops one account reusing another's default in a shared
 * browser profile. */
const LEGACY_ID_KEY = "fw.activeWorkspace";
const LEGACY_SLUG_KEY = "fw.lastWorkspaceSlug";
const PREFIX = "fw.workspacePrefs.";
const RECENTS_CAP = 10;

export interface WorkspacePrefs {
  last?: string;
  pinned?: string[];
  recents?: string[];
}

function prefsKey(principalId?: string | null): string {
  return `${PREFIX}${principalId ?? "open"}`;
}

function readPrefs(principalId?: string | null): WorkspacePrefs {
  try {
    const raw = window.localStorage.getItem(prefsKey(principalId));
    return raw ? (JSON.parse(raw) as WorkspacePrefs) : {};
  } catch {
    return {};
  }
}

function writePrefs(principalId: string | null | undefined, prefs: WorkspacePrefs): void {
  try {
    window.localStorage.setItem(prefsKey(principalId), JSON.stringify(prefs));
  } catch {
    /* memory-only navigation remains valid */
  }
}

export function lastWorkspaceSlug(principalId?: string | null): string | null {
  return readPrefs(principalId).last ?? null;
}

export function rememberWorkspaceSlug(slug: string, principalId?: string | null): void {
  const prefs = readPrefs(principalId);
  prefs.last = slug;
  prefs.recents = [slug, ...(prefs.recents ?? []).filter((s) => s !== slug)].slice(0, RECENTS_CAP);
  writePrefs(principalId, prefs);
}

export function recentWorkspaceSlugs(principalId?: string | null): string[] {
  return readPrefs(principalId).recents ?? [];
}

export function pinnedWorkspaceSlugs(principalId?: string | null): string[] {
  return readPrefs(principalId).pinned ?? [];
}

export function isWorkspacePinned(slug: string, principalId?: string | null): boolean {
  return pinnedWorkspaceSlugs(principalId).includes(slug);
}

export function toggleWorkspacePin(slug: string, principalId?: string | null): void {
  const prefs = readPrefs(principalId);
  const pinned = prefs.pinned ?? [];
  prefs.pinned = pinned.includes(slug) ? pinned.filter((s) => s !== slug) : [...pinned, slug];
  writePrefs(principalId, prefs);
}

/** Validate the stored last-opened slug against the accessible list, dropping a
 * stale one, and fold any legacy global preference into this principal's blob.
 * Returns the effective last-opened slug (or null). */
export function migrateWorkspacePreference(
  workspaces: Array<{ id: string; slug: string }>,
  principalId?: string | null,
): string | null {
  const prefs = readPrefs(principalId);
  const accessible = (slug: string | undefined): boolean =>
    slug !== undefined && workspaces.some((w) => w.slug === slug);

  // Legacy global keys predate principal scoping; fold once for whoever resolves
  // first, then remove them so a later account can't inherit the same default.
  let legacy: string | null = null;
  try {
    const legacySlug = window.localStorage.getItem(LEGACY_SLUG_KEY);
    const legacyId = window.localStorage.getItem(LEGACY_ID_KEY);
    legacy = legacySlug ?? workspaces.find((w) => w.id === legacyId)?.slug ?? null;
    window.localStorage.removeItem(LEGACY_SLUG_KEY);
    window.localStorage.removeItem(LEGACY_ID_KEY);
  } catch {
    /* ignore */
  }

  if (prefs.last === undefined && legacy !== null && accessible(legacy)) prefs.last = legacy;
  if (!accessible(prefs.last)) delete prefs.last;
  writePrefs(principalId, prefs);
  return prefs.last ?? null;
}
