/** Installation account avatar: the provider-hosted image when known, otherwise
 * the generic branch glyph. Decorative — the account login is always adjacent. */
import { GitBranch } from "lucide-react";

export function InstallationAvatar({ avatarUrl }: { avatarUrl: string | null }): JSX.Element {
  return avatarUrl !== null ? (
    <img className="int-avatar" src={avatarUrl} alt="" referrerPolicy="no-referrer" />
  ) : (
    <span className="int-icon" aria-hidden="true">
      <GitBranch className="icon" />
    </span>
  );
}
