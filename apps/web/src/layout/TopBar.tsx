/**
 * App status surface: wordmark, global command search, queue/run counts,
 * open-server warning, session state, and the mobile nav toggle.
 */
import { Link, useMatch } from "react-router-dom";
import type { UseQueryResult } from "@tanstack/react-query";
import type { MeDto } from "@flowwright/api-contract";
import { Menu, Unlock } from "lucide-react";
import { useQueueQuery, useWorkspacesQuery } from "../shared/lib/query";
import { SessionBadge } from "../features/auth/SessionBadge";
import { CommandSearch } from "./CommandSearch";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";
import { AccountMenu } from "./AccountMenu";
import { NotificationBell } from "./NotificationBell";
import { Trans, useTranslation } from "react-i18next";
import { MascotImage } from "../shared/ui/MascotImage";

export function TopBar({ me, navOpen, hasSidebar = true, onMenuToggle }: { me: UseQueryResult<MeDto>; navOpen: boolean; hasSidebar?: boolean; onMenuToggle: () => void }): JSX.Element {
  const { t } = useTranslation("shell");
  const queue = useQueueQuery().data;
  const open = me.data?.open === true;
  const authed = me.data?.authenticated === true;
  const name = me.data?.name ?? me.data?.id ?? "";
  const showStat = queue !== undefined && (queue.queued > 0 || queue.running > 0);
  // In a workspace, route to the workspace-scoped profile so it keeps the
  // workspace sidebar. Administration has its own scoped profile for the same
  // reason; only global surfaces fall back to the sidebar-less profile.
  const workspaceSlug = useMatch("/w/:workspaceSlug/*")?.params.workspaceSlug;
  const inAdmin = useMatch("/admin/*") !== null;
  const profileTo = workspaceSlug ? `/w/${encodeURIComponent(workspaceSlug)}/profile` : inAdmin ? "/admin/profile" : "/profile";
  // The inbox always renders inside a shell (for the sidebar). Off a workspace/admin
  // route, fall back to the user's first workspace rather than the sidebar-less page.
  const fallbackWs = useWorkspacesQuery().data?.[0]?.slug;
  const notifBase = workspaceSlug ?? (inAdmin ? undefined : fallbackWs);
  const notificationsTo = notifBase ? `/w/${encodeURIComponent(notifBase)}/notifications` : "/admin/notifications";

  return (
    <header className="topbar">
      {hasSidebar && (
        <button className="menu-toggle" type="button" aria-label={t("navigation.open")} aria-expanded={navOpen} onClick={onMenuToggle}>
          <Menu className="icon" aria-hidden="true" />
        </button>
      )}

      <Link className="topbar-brand" to="/home" aria-label={t("topbar.home")}>
        <MascotImage sizes="32px" />
        <span className="topbar-wordmark">FlowWright</span>
      </Link>

      <div className="topbar-search">
        <CommandSearch />
      </div>

      <div className="topbar-spacer" />

      <div className="topbar-right">
        {authed && <WorkspaceSwitcher />}
        {showStat && <span className="topbar-div" aria-hidden="true" />}
        {showStat && (
          <span className="topbar-stat" title={t("topbar.queue")}>
            <Trans ns="shell" i18nKey="topbar.queueStatus" values={{ queued: queue.queued, running: queue.running }} components={{ queued: <span className="q" />, running: <span className="r" /> }} />
          </span>
        )}
        {authed && <NotificationBell viewAllTo={notificationsTo} />}
        {open ? (
          <Link className="topbar-openavatar" to="/admin/settings" title={t("topbar.openServer")}>
            <MascotImage sizes="36px" />
            <span className="lock" aria-hidden="true"><Unlock /></span>
          </Link>
        ) : authed ? (
          <AccountMenu name={name} email={me.data?.email} role={me.data?.role} profileTo={profileTo} />
        ) : (
          <SessionBadge me={me} />
        )}
      </div>
    </header>
  );
}
