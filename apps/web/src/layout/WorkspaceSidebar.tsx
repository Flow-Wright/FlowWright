/**
 * Workspace navigation: the primary surface for operating one
 * workspace. Items are capability-gated by the server-computed
 * WorkspaceCapabilitiesDto — the UI never infers authority from a role string.
 * The secondary area shows a bounded list of this workspace's projects; it never
 * renders projects or runs from another workspace.
 *
 * A workspace-identity header and rounded nav pills lead into a capability-gated
 * Administration group and a
 * Projects section whose "New" action sits beside its header.
 */
import { FolderKanban, HardDrive, History, KeyRound, LayoutDashboard, ListChecks, LogIn, Plug, Plus, Settings, ShieldCheck, Users, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { NavLink } from "react-router-dom";
import { useWorkspaceContext } from "../shared/lib/workspace-context";
import { useMeQuery, useWorkspaceProjectsQuery, useWorkspaceUsageQuery } from "../shared/lib/query";
import { useShellLayout } from "./shell-context";
import { Dot } from "../shared/ui/Pill";
import { NavActivePill } from "../shared/ui/NavActivePill";
import { AnimatedProgressFill } from "../shared/ui/AnimatedProgressFill";
import { workspaceRoleLabel, wsSquareLetter } from "./WorkspaceSwitcher";
import { initials, wsColor } from "../shared/lib/identity";
import { useTranslation } from "react-i18next";

/** Compact size for the artifacts footer (GB-aware, unlike the MB-capped fmtBytes). */
function fmtSize(n: number): string {
  const gb = n / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = n / 1024 ** 2;
  if (mb >= 1) return `${mb.toFixed(0)} MB`;
  const kb = n / 1024;
  if (kb >= 1) return `${kb.toFixed(0)} KB`;
  return `${n} B`;
}

function NavItem({ to, icon: Icon, label, end = false, meta, onClick }: { to: string; icon: LucideIcon; label: string; end?: boolean; meta?: JSX.Element | undefined; onClick?: () => void }): JSX.Element {
  return (
    <li>
      <NavLink className={({ isActive }) => `list-link ${isActive ? "active" : ""}`} to={to} end={end} onClick={onClick}>
        {({ isActive }) => (
          <>
            {isActive && <NavActivePill layoutId="ws-nav-active" />}
            <span className="nav-icon" aria-hidden="true"><Icon className="icon" /></span>
            <span className="nav-label grow1">{label}</span>
            {meta}
          </>
        )}
      </NavLink>
    </li>
  );
}

export function WorkspaceSidebar(): JSX.Element {
  const { t } = useTranslation("shell");
  const ws = useWorkspaceContext();
  const { collapsed, navOpen, closeNav } = useShellLayout();
  const cap = ws.capabilities;
  const base = `/w/${encodeURIComponent(ws.slug)}`;
  const projects = useWorkspaceProjectsQuery(ws.id).data?.items ?? [];
  const usage = useWorkspaceUsageQuery(ws.id, true).data;
  const quota = ws.artifactQuotaBytes;
  const me = useMeQuery().data;
  const isAdmin = me?.role === "admin";
  const accountName = me?.name ?? me?.id ?? "";

  return (
    <aside className={`sidebar ${navOpen ? "open" : ""} ${collapsed ? "rail" : ""}`} aria-label={t("navigation.workspace")}>
      <div className="ws-id">
        <span className="ws-id-sq" style={{ background: wsColor(ws.slug) }} aria-hidden="true">{wsSquareLetter(ws.name)}</span>
        <span className="ws-id-text">
          <span className="ws-id-name ellip" title={ws.name}>{ws.name}</span>
          <span className="ws-id-meta">
            <code>{ws.slug}</code>
            <span className="ws-id-role">{workspaceRoleLabel(ws.role)}</span>
          </span>
        </span>
        <button className="ws-id-close" type="button" aria-label={t("navigation.closeMenu")} onClick={closeNav}>
          <X className="icon" aria-hidden="true" />
        </button>
      </div>

      <ul className="list">
        <NavItem to={base} icon={LayoutDashboard} label={t("navigation.overview")} end onClick={closeNav} />
        <NavItem to={`${base}/projects`} icon={FolderKanban} label={t("navigation.projects")} meta={projects.length > 0 ? <span className="nav-meta">{projects.length}</span> : undefined} onClick={closeNav} />
        <NavItem to={`${base}/runs`} icon={History} label={t("navigation.runs")} onClick={closeNav} />
        {cap.manageCredentials && <NavItem to={`${base}/credentials`} icon={KeyRound} label={t("navigation.credentials")} onClick={closeNav} />}
      </ul>

      {(cap.manageMembers || cap.readActivity || cap.manageSettings || cap.archiveWorkspace || cap.manageIntegrations) && (
        <div className="sidebar-group">
          <div className="sec-head">{t("navigation.instanceAdministrationLink")}</div>
          <ul className="list">
            {cap.manageMembers && <NavItem to={`${base}/members`} icon={Users} label={t("navigation.members")} onClick={closeNav} />}
            {cap.manageIntegrations && <NavItem to={`${base}/integrations`} icon={Plug} label={t("navigation.integrations")} onClick={closeNav} />}
            {cap.readActivity && <NavItem to={`${base}/activity`} icon={ListChecks} label={t("navigation.activity")} onClick={closeNav} />}
            {(cap.manageSettings || cap.archiveWorkspace) && <NavItem to={`${base}/settings`} icon={Settings} label={t("navigation.settings")} onClick={closeNav} />}
          </ul>
        </div>
      )}

      {projects.length > 0 && (
        <div className="sidebar-secondary">
          <div className="sec-head">
            <span>{t("navigation.projects")}</span>
            {cap.createProject && (
              <NavLink className="sec-action" to={`${base}/projects/new`} title={t("navigation.newProject")} onClick={closeNav}>
                <Plus className="icon" aria-hidden="true" /> {t("navigation.new")}
              </NavLink>
            )}
          </div>
          <ul className="list">
            {projects.slice(0, 8).map((p) => (
              <li key={p.id}>
                <NavLink className={({ isActive }) => `list-link project-link ${isActive ? "active" : ""}`} to={`${base}/projects/${encodeURIComponent(p.slug ?? p.id)}`} onClick={closeNav}>
                  {({ isActive }) => (
                    <>
                      {isActive && <NavActivePill layoutId="ws-proj-active" />}
                      <Dot status={p.lastRun?.status ?? ""} />
                      <div className="grow1">
                        <div className="proj-name ellip">{p.name}</div>
                        <div className="proj-sub ellip" title={p.repo}>{p.repo.replace(/^https?:\/\//, "").replace(/\.git$/, "")}</div>
                      </div>
                    </>
                  )}
                </NavLink>
              </li>
            ))}
          </ul>
        </div>
      )}

      {usage !== undefined && (
        <div className="ws-foot">
          <div className="ws-foot-row">
            <span className="ws-foot-kind" title={t("workspace.artifactStorage")}>
              <HardDrive className="ws-foot-icon" aria-hidden="true" />
              <span className="sr-only">{t("workspace.artifacts")}</span>
            </span>
            <span className="ws-foot-usage">
              {fmtSize(usage.artifactBytes)}
              {quota !== null ? ` / ${fmtSize(quota)}` : ""}
            </span>
          </div>
          {quota !== null && quota > 0 && (
            <div className="ws-foot-bar">
              <AnimatedProgressFill value={(usage.artifactBytes / quota) * 100} />
            </div>
          )}
        </div>
      )}

      {/* Mobile-only: the top bar hides admin/account on narrow screens, so the
          drawer carries them. Hidden on desktop via CSS. */}
      <div className="sidebar-mobile-foot">
        {isAdmin && (
          <NavLink className="sidebar-admin-entry" to="/admin" onClick={closeNav}>
            <ShieldCheck className="icon" aria-hidden="true" /> {t("navigation.instanceAdministrationLink")}
          </NavLink>
        )}
        {me?.authenticated === true && (
          <NavLink className="sidebar-account" to={`${base}/profile`} onClick={closeNav} title={accountName}>
            <span className="sidebar-account-av" aria-hidden="true">{initials(accountName || "?")}</span>
            <span className="sidebar-account-text">
              <span className="sidebar-account-name ellip">{accountName}</span>
              {me.email !== undefined && me.email !== "" && <span className="sidebar-account-email ellip">{me.email}</span>}
            </span>
            <LogIn className="icon sidebar-account-arrow" aria-hidden="true" />
          </NavLink>
        )}
      </div>
    </aside>
  );
}
