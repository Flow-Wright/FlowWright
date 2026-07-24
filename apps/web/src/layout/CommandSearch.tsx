/**
 * Command palette — the top bar's search-and-act overlay. `/` or Cmd/Ctrl+K
 * opens it. Inside a workspace, search is scoped to that workspace (scoped
 * projects + scoped run search); outside a workspace it is an instance-admin
 * global search, with each hit tagged by its owning workspace. Alongside search
 * results, a "Commands" group offers navigation and app actions (scoped to what
 * the current user can already reach). A "Keyboard shortcuts" command opens a
 * small cheatsheet dialog.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useMatch, useNavigate } from "react-router-dom";
import type { LucideIcon } from "lucide-react";
import { Cpu, FolderKanban, GitBranch, History, Keyboard, LayoutDashboard, Moon, Plus, Search, Settings, ShieldCheck, Sun, UserRound } from "lucide-react";
import { useMeQuery, useProjectsQuery, useRunSearchQuery, useWorkspaceProjectsQuery, useWorkspaceRunSearchQuery, useWorkspacesQuery } from "../shared/lib/query";
import { Dot, StatusText } from "../shared/ui/Pill";
import { Modal } from "../shared/ui/Modal";
import { switchTheme, useThemeStore } from "../shared/lib/theme";
import { fmtDur, runIdLabel } from "../shared/lib/util";
import { useDebouncedValue } from "../shared/lib/use-debounced-value";
import { useTranslation } from "react-i18next";

interface Hit {
  key: string;
  kind: "project" | "run";
  label: string;
  sub: string;
  branch?: string;
  status: string;
  to: string;
}

interface Command {
  key: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
}

const FOCUSABLE = 'button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex="-1"])';
const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

/** The keyboard cheatsheet, reachable via the "Keyboard shortcuts" command. */
function ShortcutsModal({ onClose }: { onClose: () => void }): JSX.Element {
  const { t } = useTranslation("shell");
  const rows: Array<[string, string]> = [
    [t("shortcuts.open"), `/ · ${isMac ? "⌘K" : "Ctrl+K"}`],
    [t("shortcuts.close"), "Esc"],
    [t("shortcuts.navigate"), "↑ ↓"],
    [t("shortcuts.select"), "Enter"],
  ];
  return (
    <Modal labelledBy="shortcuts-title" onClose={onClose}>
      <h2 id="shortcuts-title" className="modal-title">{t("shortcuts.title")}</h2>
      <ul className="shortcut-list">
        {rows.map(([label, keys]) => (
          <li key={label}>
            <span>{label}</span>
            <kbd>{keys}</kbd>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

export function CommandSearch(): JSX.Element {
  const { t } = useTranslation("shell");
  const navigate = useNavigate();
  const location = useLocation();
  const workspaceMatch = useMatch("/w/:workspaceSlug/*");
  const inWorkspace = workspaceMatch !== null;
  const workspaces = useWorkspacesQuery().data ?? [];
  const workspace = workspaces.find((w) => w.slug === workspaceMatch?.params.workspaceSlug);
  const isAdmin = useMeQuery().data?.role === "admin";
  const themeLocked = useThemeStore((s) => s.locked);
  const resolvedTheme = useThemeStore((s) => s.resolved);
  const [open, setOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const debouncedQ = useDebouncedValue(q);
  const needle = q.trim().toLowerCase();

  // Workspace mode: scoped data. Global mode (admins outside a workspace): the
  // instance-wide collections. Each query is gated so non-scoped endpoints are
  // never hit from the normal workspace flow.
  const globalMode = !inWorkspace && isAdmin;
  const wsId = inWorkspace ? workspace?.id ?? "" : "";
  const scopedProjects = useWorkspaceProjectsQuery(wsId, {}, open && inWorkspace).data?.items ?? [];
  const scopedRuns = useWorkspaceRunSearchQuery(wsId, open && inWorkspace ? debouncedQ.trim() : "").data?.runs ?? [];
  const globalProjects = useProjectsQuery(open && globalMode).data ?? [];
  const globalRuns = useRunSearchQuery(open && globalMode ? debouncedQ.trim() : "").data?.runs ?? [];

  const slugOf = (id: string | null): string | undefined => workspaces.find((w) => w.id === id)?.slug;
  const nameOf = (id: string | null): string | undefined => workspaces.find((w) => w.id === id)?.name;

  // Open on "/" or Cmd/Ctrl+K from anywhere outside a text field; close on Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const el = e.target as HTMLElement | null;
      const typing = el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
      const opener = (e.key === "/" && !typing) || (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey) && !typing);
      if (opener && !open) {
        e.preventDefault();
        setOpen(true);
      } else if (e.key === "Escape" && open) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Focus contract: focus the input on open, trap Tab inside the panel, and
  // restore focus to the invoker on close.
  useEffect(() => {
    if (!open) {
      setQ("");
      setCursor(0);
      return;
    }
    restoreRef.current = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    const onTab = (e: KeyboardEvent): void => {
      if (e.key !== "Tab") return;
      const f = panelRef.current ? Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)) : [];
      if (f.length === 0) return;
      const first = f[0]!;
      const last = f[f.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onTab, true);
    return () => {
      document.removeEventListener("keydown", onTab, true);
      restoreRef.current?.focus?.();
    };
  }, [open]);

  const hits = useMemo<Hit[]>(() => {
    const projectsSrc = inWorkspace ? scopedProjects : globalProjects;
    const matchProj = projectsSrc
      .filter((p) => needle === "" || p.name.toLowerCase().includes(needle) || p.repo.toLowerCase().includes(needle))
      .slice(0, 6)
      .map<Hit>((p) => {
        const slug = inWorkspace ? workspace?.slug : slugOf(p.workspaceId);
        const repo = p.repo.replace(/^https?:\/\//, "").replace(/\.git$/, "");
        return {
          key: `p:${p.id}`,
          kind: "project",
          label: p.name,
          sub: globalMode && nameOf(p.workspaceId) ? `${repo} · ${nameOf(p.workspaceId)}` : repo,
          status: p.lastRun?.status ?? "",
          to: slug ? `/w/${encodeURIComponent(slug)}/projects/${encodeURIComponent(p.slug ?? p.id)}` : `/projects/${encodeURIComponent(p.id)}`,
        };
      });
    const runsSrc = inWorkspace ? scopedRuns : globalRuns;
    const matchRun = runsSrc.map<Hit>((r) => {
      const slug = inWorkspace ? workspace?.slug : slugOf(r.workspaceId);
      const base = `${runIdLabel(r)}${r.gitBranch ? ` · ${r.gitBranch}` : ""} · ${fmtDur(r.durationMs)}`;
      return {
        key: `r:${r.id}`,
        kind: "run",
        label: r.pipeline,
        sub: globalMode && nameOf(r.workspaceId) ? `${base} · ${nameOf(r.workspaceId)}` : base,
        ...(r.gitBranch ? { branch: r.gitBranch } : {}),
        status: r.status,
        to: slug ? `/w/${encodeURIComponent(slug)}/runs/${encodeURIComponent(r.id)}` : `/runs/${encodeURIComponent(r.id)}`,
      };
    });
    return [...matchProj, ...matchRun];
  }, [needle, scopedProjects, globalProjects, scopedRuns, globalRuns, inWorkspace, globalMode, workspace?.slug, workspaces]);

  // Static actions: navigation + app actions the current UI already offers
  // (sidebar routes, new-project, account-menu theme toggle, profile).
  const commands = useMemo<Command[]>(() => {
    const goTo = (to: string) => (): void => { void navigate(to); };
    const base = workspace ? `/w/${encodeURIComponent(workspace.slug)}` : "";
    const profileTo = inWorkspace && workspace ? `${base}/profile` : location.pathname.startsWith("/admin") ? "/admin/profile" : "/profile";
    const all: Command[] = [
      ...(inWorkspace && workspace
        ? [
            { key: "c:overview", label: t("commands.overview"), icon: LayoutDashboard, run: goTo(base) },
            { key: "c:projects", label: t("commands.projects"), icon: FolderKanban, run: goTo(`${base}/projects`) },
            { key: "c:runs", label: t("commands.runs"), icon: History, run: goTo(`${base}/runs`) },
            { key: "c:newProject", label: t("commands.newProject"), icon: Plus, run: goTo(`${base}/projects/new`) },
          ]
        : []),
      { key: "c:profile", label: t("commands.profile"), icon: UserRound, run: goTo(profileTo) },
      ...(isAdmin
        ? [
            { key: "c:admin", label: t("commands.admin"), icon: ShieldCheck, run: goTo("/admin") },
            { key: "c:workers", label: t("commands.workers"), icon: Cpu, run: goTo("/admin/workers") },
            { key: "c:serverSettings", label: t("commands.serverSettings"), icon: Settings, run: goTo("/admin/settings") },
          ]
        : []),
      ...(!themeLocked
        ? [{ key: "c:theme", label: t("commands.toggleTheme"), icon: resolvedTheme === "dark" ? Sun : Moon, run: (): void => switchTheme(resolvedTheme === "dark" ? "light" : "dark") }]
        : []),
      { key: "c:shortcuts", label: t("commands.shortcuts"), icon: Keyboard, run: (): void => setShortcutsOpen(true) },
    ];
    return all.filter((c) => needle === "" || c.label.toLowerCase().includes(needle));
  }, [needle, inWorkspace, workspace, isAdmin, themeLocked, resolvedTheme, location.pathname, navigate, t]);

  const total = hits.length + commands.length;

  const go = (hit: Hit | undefined): void => {
    if (!hit) return;
    navigate(hit.to);
    setOpen(false);
  };

  const runCommand = (cmd: Command | undefined): void => {
    if (!cmd) return;
    setOpen(false);
    cmd.run();
  };

  const onInputKey = (e: React.KeyboardEvent): void => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor((c) => Math.min(c + 1, Math.max(total - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (cursor < hits.length) go(hits[cursor]);
      else runCommand(commands[cursor - hits.length]);
    }
  };

  const projectHits = hits.filter((h) => h.kind === "project");
  const runHits = hits.filter((h) => h.kind === "run");
  let idx = -1;

  return (
    <>
      <button type="button" className="cmd-search" aria-label={t("search.label")} onClick={() => setOpen(true)}>
        <Search className="icon" aria-hidden="true" />
        <span className="cmd-search-text">{t("search.placeholder")}</span>
        <span className="cmd-kbd" aria-hidden="true">{isMac ? "⌘K" : "Ctrl+K"}</span>
      </button>

      {open &&
        createPortal(
          <div className="cmd-overlay" role="dialog" aria-modal="true" aria-label={t("search.dialog")} onClick={() => setOpen(false)}>
            <div className="cmd-panel" ref={panelRef} onClick={(e) => e.stopPropagation()}>
              <input
                ref={inputRef}
                className="cmd-input"
                placeholder={globalMode ? t("search.allWorkspaces") : t("search.placeholder")}
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  setCursor(0);
                }}
                onKeyDown={onInputKey}
              />
              <div className="cmd-results">
                {total === 0 && <div className="cmd-empty">{!inWorkspace && !isAdmin ? t("search.enterWorkspace") : t("search.noMatches")}</div>}
                {projectHits.length > 0 && <div className="cmd-group">{t("search.projects")}</div>}
                {projectHits.map((h) => {
                  idx += 1;
                  const active = idx === cursor;
                  return (
                    <button key={h.key} type="button" className={`cmd-item ${active ? "active" : ""}`} onClick={() => go(h)}>
                      <Dot status={h.status} />
                      <span>{h.label}</span>
                      <span className="cmd-item-sub">{h.sub}</span>
                    </button>
                  );
                })}
                {runHits.length > 0 && <div className="cmd-group">{t("search.runs")}</div>}
                {runHits.map((h) => {
                  idx += 1;
                  const active = idx === cursor;
                  return (
                    <button key={h.key} type="button" className={`cmd-item ${active ? "active" : ""}`} onClick={() => go(h)}>
                      {h.status ? <StatusText status={h.status} /> : <Dot status="" />}
                      <span>{h.label}</span>
                      {h.branch !== undefined && <GitBranch className="icon-inline" aria-hidden="true" />}
                      <span className="cmd-item-sub">{h.sub}</span>
                    </button>
                  );
                })}
                {commands.length > 0 && <div className="cmd-group">{t("commands.group")}</div>}
                {commands.map((c) => {
                  idx += 1;
                  const active = idx === cursor;
                  const Icon = c.icon;
                  return (
                    <button key={c.key} type="button" className={`cmd-item ${active ? "active" : ""}`} onClick={() => runCommand(c)}>
                      <Icon className="icon" aria-hidden="true" />
                      <span>{c.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {shortcutsOpen && <ShortcutsModal onClose={() => setShortcutsOpen(false)} />}
    </>
  );
}
