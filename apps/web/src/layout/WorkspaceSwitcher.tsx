/**
 * Active-workspace switcher for the top bar.
 * With more than one workspace it's an interactive selector (button + dropdown);
 * with a single workspace it degrades to the workspace name as quiet, silent
 * context (never an "All workspaces" option). Hidden entirely outside a
 * workspace-scoped route, where there is no active workspace to show.
 */
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Link, useMatch } from "react-router-dom";
import { useWorkspacesQuery } from "../shared/lib/query";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n";
import { wsColor } from "../shared/lib/identity";

export const WORKSPACE_ROLE_LABEL: Record<string, string> = {
  workspace_admin: "roles.admin",
  workspace_member: "roles.member",
  workspace_viewer: "roles.viewer",
  instance_admin: "roles.admin",
};
export const workspaceRoleLabel = (role: string): string => {
  const key = WORKSPACE_ROLE_LABEL[role];
  return key ? i18n.t(key as "roles.admin", { ns: "shell" }) : role;
};

/** First letter of a workspace name, for the identity square. */
export const wsSquareLetter = (name: string): string => name.trim().charAt(0).toUpperCase() || "?";

export function WorkspaceSwitcher(): JSX.Element | null {
  const { t } = useTranslation("shell");
  const workspaces = useWorkspacesQuery().data ?? [];
  const match = useMatch("/w/:workspaceSlug/*");
  const activeSlug = match?.params.workspaceSlug;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!activeSlug) return null;
  const active = workspaces.find((w) => w.slug === activeSlug);
  if (!active) return null;

  // Single workspace → quiet, non-interactive context.
  if (workspaces.length < 2) {
    return (
      <span className="tb-ws-quiet" title={t("workspace.yourWorkspace")}>
        <span className="tb-ws-sq" style={{ background: wsColor(active.slug) }} aria-hidden="true">
          {wsSquareLetter(active.name)}
        </span>
        <span className="tb-ws-name">{active.name}</span>
      </span>
    );
  }

  return (
    <div className="tb-ws" ref={ref}>
      <button
        type="button"
        className="tb-ws-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("workspace.switch")}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="tb-ws-sq" style={{ background: wsColor(active.slug) }} aria-hidden="true">
          {wsSquareLetter(active.name)}
        </span>
        <span className="tb-ws-name">{active.name}</span>
        <ChevronDown className="icon" aria-hidden="true" />
      </button>

      {open && (
        <div className="tb-ws-menu" role="menu">
          <div className="tb-ws-menu-head">{t("workspace.switch")}</div>
          {workspaces.map((w) => (
            <Link
              key={w.id}
              role="menuitem"
              className={`tb-ws-row ${w.slug === activeSlug ? "active" : ""}`}
              to={`/w/${encodeURIComponent(w.slug)}`}
              onClick={() => setOpen(false)}
            >
              <span className="tb-ws-sq" style={{ background: wsColor(w.slug) }} aria-hidden="true">
                {wsSquareLetter(w.name)}
              </span>
              <span className="tb-ws-row-text">
                <span className="tb-ws-row-name">
                  {w.name}
                  {w.archived ? t("workspace.archived") : ""}
                </span>
                <code className="tb-ws-row-meta">
                  {w.slug} · {workspaceRoleLabel(w.role).toLocaleLowerCase(i18n.language)}
                </code>
              </span>
              {w.slug === activeSlug && <Check className="tb-ws-check" aria-hidden="true" />}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
