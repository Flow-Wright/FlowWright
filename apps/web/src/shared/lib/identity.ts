/** Shared identity visuals: initials + deterministic avatar colours, so the
 * same user/workspace renders identically everywhere. */

/** Up-to-two-letter initials from a display name, username, or email. */
export function initials(name: string): string {
  const parts = name.trim().split(/[\s.@:_-]+/).filter(Boolean);
  const letters = parts.length >= 2 ? `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}` : name.trim().slice(0, 2);
  return (letters || "?").toUpperCase();
}

function hashKey(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h;
}

const WS_COLORS = ["#2c6a87", "#3a7d56", "#9a6a2e", "#6a4ea8", "#b1573f", "#2f7d7a"];
const AVATAR_COLORS = ["#3a4a52", "#6b5b73", "#7a5a3a", "#3f6b4e", "#5a5f7a", "#7a3f52", "#4a6b7a", "#6b6b3a"];

/** Deterministic identity colour for a workspace square/tile (key by slug). */
export function wsColor(slug: string): string {
  return WS_COLORS[hashKey(slug) % WS_COLORS.length] as string;
}

/** Deterministic identity colour for a member avatar (key by user id). */
export function avatarColor(userId: string): string {
  return AVATAR_COLORS[hashKey(userId) % AVATAR_COLORS.length] as string;
}
