import { useState } from "react";
import { Link } from "react-router-dom";
import type { RunSummaryDto, WorkspaceWithRoleDto } from "@flowwright/api-contract";
import { ArrowRight, ChevronDown, Pin, Plus, ShieldCheck } from "lucide-react";
import { useConfigQuery, useCreateWorkspaceMutation, useMeQuery, useRunsQuery, useWorkspacesQuery } from "../../shared/lib/query";
import { isWorkspacePinned, lastWorkspaceSlug, pinnedWorkspaceSlugs, recentWorkspaceSlugs, toggleWorkspacePin } from "../../shared/lib/workspace";
import { can } from "../../shared/lib/permissions";
import { fmtAgo } from "../../shared/lib/util";
import { StateView } from "../../shared/ui/StateView";
import { Modal } from "../../shared/ui/Modal";
import { Dot } from "../../shared/ui/Pill";
import { WorkspaceCreateModal } from "./WorkspaceCreateModal";
import { roleLabel } from "./WorkspacesPage";
import { useTranslation } from "react-i18next";
import { initials, wsColor } from "../../shared/lib/identity";

/** The Workspace Hub (doc 34): a sidebar-less, hero-led home to resume, choose,
 * find, and pin an accessible workspace. A greeting + resume hero + live recent
 * runs sit above the workspace list (pinned → last-opened → recent → alphabetical;
 * archived collapse into a secondary region). Search appears above the threshold.
 * Actions are gated by server capabilities, never role strings. */
const SEARCH_THRESHOLD = 6;
const DAY_MS = 86_400_000;

const byNameThenSlug = (a: WorkspaceWithRoleDto, b: WorkspaceWithRoleDto): number =>
  a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug);

function sortActive(ws: WorkspaceWithRoleDto[], pinned: string[], recents: string[], last: string | null): WorkspaceWithRoleDto[] {
  const rank = (w: WorkspaceWithRoleDto): number => (pinned.includes(w.slug) ? 0 : w.slug === last ? 1 : 2);
  const recentIdx = (slug: string): number => { const i = recents.indexOf(slug); return i === -1 ? Number.POSITIVE_INFINITY : i; };
  return [...ws].sort((a, b) => rank(a) - rank(b) || recentIdx(a.slug) - recentIdx(b.slug) || byNameThenSlug(a, b));
}

type Health = "failed" | "active" | "healthy" | "idle";
function workspaceHealth(w: WorkspaceWithRoleDto): { kind: Health; count: number } {
  if (w.attention?.kind === "failed_runs") return { kind: "failed", count: w.attention.count ?? 0 };
  if ((w.activeRunCount ?? 0) > 0) return { kind: "active", count: w.activeRunCount ?? 0 };
  if (w.lastActivityAt && Date.now() - w.lastActivityAt < DAY_MS) return { kind: "healthy", count: 0 };
  return { kind: "idle", count: 0 };
}

function WorkspaceRow({ w, pinned, principalId, onPinToggle }: { w: WorkspaceWithRoleDto; pinned: boolean; principalId: string | undefined; onPinToggle: () => void }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const url = `/w/${encodeURIComponent(w.slug)}`;
  const h = workspaceHealth(w);
  const healthLabel = h.kind === "failed" ? t("hub.status.failed", { count: h.count })
    : h.kind === "active" ? t("hub.status.active", { count: h.count })
    : h.kind === "healthy" ? t("hub.status.healthy") : t("hub.status.idle");
  return (
    <div className={`hub-row ${w.attention ? "warn" : ""}`}>
      <div className="hub-avatar" style={{ background: wsColor(w.slug) }} aria-hidden="true">{initials(w.name)}</div>
      <div className="hub-row-main">
        <div className="hub-row-name">
          <span className="name">{w.name}</span>
          <button
            type="button"
            className={`hub-pin ${pinned ? "on" : ""}`}
            aria-pressed={pinned}
            aria-label={t(pinned ? "hub.unpin" : "hub.pin", { name: w.name })}
            onClick={() => { toggleWorkspacePin(w.slug, principalId); onPinToggle(); }}
          >
            <Pin className="icon" aria-hidden="true" />
          </button>
        </div>
        <div className="hub-row-meta">
          <code>{w.slug}</code> · {roleLabel(w.role)}
          {typeof w.projectCount === "number" && <> · {t("hub.projects", { count: w.projectCount })}</>}
        </div>
        {w.attention?.kind === "failed_runs" && (
          <p className="hub-attn">{t("hub.failedRuns", { count: w.attention.count ?? 0 })}</p>
        )}
      </div>
      <div className={`hub-status ${h.kind}`}>
        <span className="hub-dot" aria-hidden="true" />
        <span>{healthLabel}</span>
      </div>
      <Link className="hub-open" to={url} aria-label={t("hub.openNamed", { name: w.name })}>
        {t("entry.open")}<ArrowRight className="icon" aria-hidden="true" />
      </Link>
    </div>
  );
}

function ResumeCard({ w }: { w: WorkspaceWithRoleDto }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const url = `/w/${encodeURIComponent(w.slug)}`;
  return (
    <div className="hub-resume">
      <span className="hub-eyebrow accent">{t("hub.resumeLabel")}</span>
      <div className="hub-resume-id">
        <div className="hub-avatar lg" style={{ background: wsColor(w.slug) }} aria-hidden="true">{initials(w.name)}</div>
        <div className="hub-resume-who">
          <div className="hub-resume-name">{w.name}</div>
          <div className="hub-resume-meta">
            {roleLabel(w.role)}
            {typeof w.projectCount === "number" && <> · {t("hub.projects", { count: w.projectCount })}</>}
            {w.lastActivityAt && <> · {t("hub.openedAgo", { ago: fmtAgo(w.lastActivityAt) })}</>}
          </div>
        </div>
      </div>
      <div className="hub-resume-actions">
        <Link className="btn btn--primary btn--lg" to={url}>{t("hub.openWorkspace")}<ArrowRight className="icon" aria-hidden="true" /></Link>
        {w.capabilities.createProject && (
          <Link className="btn btn--secondary btn--lg" to={`${url}/projects/new`} aria-label={t("hub.newProjectIn", { name: w.name })}>{t("hub.newProject")}</Link>
        )}
      </div>
    </div>
  );
}

function RecentRuns({ runs, workspaceName }: { runs: RunSummaryDto[]; workspaceName: (id: string | null) => string | undefined }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const live = runs.some((r) => r.status === "running");
  return (
    <aside className="hub-runs">
      <div className="hub-runs-head">
        <span className="hub-eyebrow">{t("hub.recentRuns")}</span>
        {live && <span className="hub-live"><span className="hub-live-dot" aria-hidden="true" />{t("hub.live")}</span>}
      </div>
      {runs.length === 0 ? (
        <p className="meta">{t("hub.noRuns")}</p>
      ) : (
        <div className="hub-run-list">
          {runs.slice(0, 5).map((r) => (
            <div key={r.id} className="hub-run-row">
              <Dot status={r.status} />
              <div className="hub-run-main">
                <div className="hub-run-name">{r.pipeline}</div>
                <div className="hub-run-sub">{workspaceName(r.workspaceId) ?? r.gitBranch ?? r.status}</div>
              </div>
              <span className="hub-run-ago">{fmtAgo(r.finishedAt ?? r.startedAt)}</span>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}

export function WorkspaceSelectPage(): JSX.Element {
  const { t } = useTranslation("workspaces");
  const me = useMeQuery().data;
  const config = useConfigQuery().data;
  const query = useWorkspacesQuery();
  const runs = useRunsQuery(true).data ?? [];
  const create = useCreateWorkspaceMutation();
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const [, bumpPins] = useState(0);
  const onPinToggle = (): void => bumpPins((n) => n + 1);

  if (query.isLoading) return <StateView state={{ kind: "loading", message: t("inventory.loading") }} />;
  if (query.isError) return <StateView state={{ kind: "error", message: t("inventory.loadError") }} />;
  const workspaces = query.data ?? [];

  const principalId = me?.id;
  const pinned = pinnedWorkspaceSlugs(principalId);
  const recents = recentWorkspaceSlugs(principalId);
  const last = lastWorkspaceSlug(principalId);

  const q = search.trim().toLowerCase();
  const match = (w: WorkspaceWithRoleDto): boolean => q === "" || w.name.toLowerCase().includes(q) || w.slug.toLowerCase().includes(q);
  const active = sortActive(workspaces.filter((w) => !w.archived && match(w)), pinned, recents, last);
  const archived = workspaces.filter((w) => w.archived && match(w)).sort(byNameThenSlug);

  const showSearch = workspaces.length > SEARCH_THRESHOLD;
  // Reaching the hub with a valid last-opened means the user explicitly opened it
  // (the entry resolver would otherwise have resumed straight into that workspace).
  const resume = last ? workspaces.find((w) => w.slug === last && !w.archived) : undefined;
  const showHero = Boolean(resume) || runs.length > 0;

  const hour = new Date().getHours();
  const slot = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
  const greeting = me?.name
    ? t(`hub.greeting.${slot}` as "hub.greeting.morning", { name: me.name })
    : t(`hub.greeting.${slot}Plain` as "hub.greeting.morningPlain");
  const attentionCount = workspaces.filter((w) => !w.archived && w.attention).length;
  const subline = attentionCount > 0 ? t("hub.sublineAttention", { count: attentionCount }) : t("hub.subline");

  const wsNameById = new Map(workspaces.map((w) => [w.id, w.name]));
  const workspaceName = (id: string | null): string | undefined => (id ? wsNameById.get(id) : undefined);

  return (
    <div className="ws-hub">
      <header className="ws-hub-greeting">
        <div>
          <h1>{greeting}</h1>
          <p className="meta">{subline}</p>
        </div>
        {can(me, "workspace:create") && (
          <button className="ws-new" type="button" onClick={() => setCreating(true)}>
            <Plus className="icon" aria-hidden="true" /> {t("hub.newWorkspace")}
          </button>
        )}
      </header>

      {showHero && (
        <section className={`hub-hero ${resume ? "" : "no-resume"}`} aria-label={t("hub.resumeLabel")}>
          {resume && <ResumeCard w={resume} />}
          <RecentRuns runs={runs} workspaceName={workspaceName} />
        </section>
      )}

      <section aria-labelledby="hub-workspaces">
        <div className="hub-list-head">
          <h2 id="hub-workspaces">{t("hub.yours")}</h2>
          <span className="hub-count">{active.length}</span>
          {showSearch && (
            <input
              type="search"
              className="hub-filter"
              aria-label={t("hub.search")}
              placeholder={t("hub.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
        </div>
        {active.length === 0 ? (
          <p className="meta">{t("hub.noMatches")}</p>
        ) : (
          <div className="hub-list">
            {active.map((w) => (
              <WorkspaceRow key={w.id} w={w} pinned={isWorkspacePinned(w.slug, principalId)} principalId={principalId} onPinToggle={onPinToggle} />
            ))}
          </div>
        )}
      </section>

      {archived.length > 0 && (
        <details className="ws-hub-archived">
          <summary>
            <ChevronDown className="icon hub-archived-caret" aria-hidden="true" />
            {t("hub.archivedSection", { count: archived.length })}
          </summary>
          <div className="hub-list">
            {archived.map((w) => (
              <WorkspaceRow key={w.id} w={w} pinned={isWorkspacePinned(w.slug, principalId)} principalId={principalId} onPinToggle={onPinToggle} />
            ))}
          </div>
        </details>
      )}

      {me?.role === "admin" && (
        <section className="hub-admin-card" aria-labelledby="hub-admin">
          <div className="hub-admin-icon" aria-hidden="true"><ShieldCheck className="icon" /></div>
          <div className="hub-admin-main">
            <div className="hub-admin-title">
              <h2 id="hub-admin">{t("hub.adminTitle")}</h2>
              <span className="hub-admin-badge">{t("hub.adminBadge")}</span>
            </div>
            <p className="meta">{t("hub.adminDesc")}</p>
          </div>
          <div className="hub-admin-actions">
            <Link className="btn btn--primary btn--md" to="/admin">{t("hub.openAdmin")}<ArrowRight className="icon" aria-hidden="true" /></Link>
            {config?.onboardingDismissed !== true && (
              <Link className="btn btn--md hub-admin-setup" to="/getting-started">{t("hub.setupInstance")}</Link>
            )}
          </div>
        </section>
      )}

      {creating && (
        <Modal labelledBy="ws-create-title" onClose={() => setCreating(false)}>
          <WorkspaceCreateModal
            pending={create.isPending}
            onCancel={() => setCreating(false)}
            onSubmit={(body) => create.mutate(body, { onSuccess: () => setCreating(false) })}
          />
        </Modal>
      )}
    </div>
  );
}
