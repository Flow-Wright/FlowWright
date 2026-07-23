/**
 * Instance-administration navigation: a surface distinct from any
 * workspace. It governs global resources — workspaces inventory, workers, users,
 * instance credentials, instance audit, and server settings — and never reuses
 * the workspace switcher as an "All" mode.
 */
import { ArrowLeft, Building2, Cpu, GitBranch, KeyRound, LayoutDashboard, ListChecks, Megaphone, Settings, Users } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { NavLink } from "react-router-dom";
import { useShellLayout } from "./shell-context";
import { NavActivePill } from "../shared/ui/NavActivePill";
import { useTranslation } from "react-i18next";

function NavItem({ to, icon: Icon, label, end = false }: { to: string; icon: LucideIcon; label: string; end?: boolean }): JSX.Element {
  return (
    <li>
      <NavLink className={({ isActive }) => `list-link ${isActive ? "active" : ""}`} to={to} end={end}>
        {({ isActive }) => (
          <>
            {isActive && <NavActivePill layoutId="admin-nav-active" />}
            <span className="nav-icon" aria-hidden="true"><Icon className="icon" /></span>
            <span className="nav-label grow1">{label}</span>
          </>
        )}
      </NavLink>
    </li>
  );
}

export function AdminSidebar(): JSX.Element {
  const { t } = useTranslation(["shell", "common"]);
  const { collapsed, navOpen, closeNav } = useShellLayout();
  return (
    <aside className={`sidebar ${navOpen ? "open" : ""} ${collapsed ? "rail" : ""}`} aria-label={t("navigation.instanceAdministration")}>
      <div className="sec-head">{t("navigation.administration", { ns: "common" })}</div>
      <ul className="list">
        <NavItem to="/admin" icon={LayoutDashboard} label={t("navigation.overview")} end />
        <NavItem to="/admin/workspaces" icon={Building2} label={t("navigation.workspaces")} />
        <NavItem to="/admin/workers" icon={Cpu} label={t("navigation.workers")} />
        <NavItem to="/admin/users" icon={Users} label={t("navigation.users")} />
        <NavItem to="/admin/credentials" icon={KeyRound} label={t("navigation.credentials")} />
        <NavItem to="/admin/announcements" icon={Megaphone} label={t("navigation.announcements")} />
        <NavItem to="/admin/source-control" icon={GitBranch} label={t("navigation.sourceControl")} />
        <NavItem to="/admin/audit" icon={ListChecks} label={t("navigation.audit")} />
        <NavItem to="/admin/settings" icon={Settings} label={t("navigation.serverSettings")} />
      </ul>
      <div className="admin-sidebar-foot">
        <NavLink className="list-link admin-exit" to="/" onClick={closeNav} title={t("navigation.exitAdministration")}>
          <span className="nav-icon" aria-hidden="true"><ArrowLeft className="icon" /></span>
          <span className="nav-label grow1">{t("navigation.exitAdministration")}</span>
        </NavLink>
      </div>
    </aside>
  );
}
