/**
 * Workspaces index — the instance-admin inventory of every workspace the caller
 * belongs to (instance admins see all). The page header and New-workspace modal
 * lead into a KPI
 * card row, All/Active/Archived filter tabs, and a carded table. Each row links
 * to the workspace detail page; the arrow enters the workspace.
 */
import { useState } from "react";
import "../../styles/admin.css";
import { Link } from "react-router-dom";
import type { WorkspaceWithRoleDto } from "@flowwright/api-contract";
import { ArrowRight, Plus } from "lucide-react";
import { useCreateWorkspaceMutation, useMeQuery, useProjectsQuery, useWorkspaceUsageQuery, useWorkspacesQuery } from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { fmtBytes } from "../../shared/lib/util";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { PageHeader } from "../../shared/ui/PageHeader";
import { SegmentedControl } from "../../shared/ui/FilterBar";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { Modal } from "../../shared/ui/Modal";
import { WorkspaceCreateModal } from "./WorkspaceCreateModal";
import { AnimatedProgressFill } from "../../shared/ui/AnimatedProgressFill";
import { useTranslation } from "react-i18next";
import { i18n } from "../../i18n";
import { initials } from "../../shared/lib/identity";

export const roleLabel = (r: string): string => r === "instance_admin" ? i18n.t("roles.instanceAdmin", { ns: "workspaces" }) : i18n.t(`roles.${r.replace("workspace_", "")}` as "roles.admin", { ns: "workspaces", defaultValue: r });

/** Quota cell — fetches artifact usage only when the workspace has a quota,
 * so it can show a used/quota fill bar. */
function QuotaCell({ w }: { w: WorkspaceWithRoleDto }): JSX.Element {
  const hasQuota = w.artifactQuotaBytes !== null;
  const used = useWorkspaceUsageQuery(w.id, hasQuota).data?.artifactBytes ?? 0;
  const quota = w.artifactQuotaBytes ?? 0;
  const pct = hasQuota && quota > 0 ? Math.min(100, Math.round((used / quota) * 100)) : 0;
  const barClass = used > quota ? "over" : pct >= 85 ? "warn" : "";
  if (!hasQuota) return <span className="ws-mono">—</span>;
  return (
    <div className="ws-quota">
      <div className="ws-bar"><AnimatedProgressFill value={pct} className={barClass || undefined} /></div>
      <span className="ws-quota-txt">{fmtBytes(used)} / {fmtBytes(quota)}</span>
    </div>
  );
}

type Filter = "all" | "active" | "archived";

export function WorkspacesPage(): JSX.Element {
  const { t } = useTranslation("workspaces");
  const me = useMeQuery().data;
  const query = useWorkspacesQuery();
  const workspaces = query.data ?? [];
  const projects = useProjectsQuery().data ?? [];
  const projectCount = (workspaceId: string): number => projects.filter((p) => p.workspaceId === workspaceId).length;
  const create = useCreateWorkspaceMutation();
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");

  const archivedCount = workspaces.filter((w) => w.archived).length;
  const activeCount = workspaces.length - archivedCount;
  const totalConcurrency = workspaces.reduce((sum, w) => sum + (w.maxConcurrency ?? 0), 0);
  const totalQuota = workspaces.reduce((sum, w) => sum + (w.artifactQuotaBytes ?? 0), 0);
  const shown = workspaces.filter((w) => (filter === "all" ? true : filter === "archived" ? w.archived : !w.archived));

  const state = resolveState({
    isLoading: query.isLoading,
    error: query.error,
    isEmpty: workspaces.length === 0,
    messages: { loading: t("inventory.loading"), empty: t("inventory.empty"), error: t("inventory.loadError") },
  });

  const segments: Array<{ value: Filter; label: string; count: number }> = [
    { value: "all", label: t("inventory.all"), count: workspaces.length },
    { value: "active", label: t("inventory.active"), count: activeCount },
    { value: "archived", label: t("inventory.archived"), count: archivedCount },
  ];

  const newButton = (
    <button className="ws-new" type="button" onClick={() => setCreating(true)}><Plus className="icon" aria-hidden="true" /> {t("create.title")}</button>
  );

  const columns: Column<WorkspaceWithRoleDto>[] = [
    {
      key: "name",
      header: t("inventory.workspace"),
      primary: true,
      cell: (w) => (
        <div className="ws-name-cell">
          <span className="ws-avatar" aria-hidden="true">{initials(w.name)}</span>
          <span className="ws-name-wrap">
            <span className="ws-name">{w.name}</span>
            <code className="ws-slug-tag">{w.slug}</code>
          </span>
          {w.archived && <span className="badge ws-arch">{t("archived")}</span>}
        </div>
      ),
    },
    { key: "role", header: t("inventory.role"), cell: (w) => <span className="badge">{roleLabel(w.role)}</span> },
    { key: "projects", header: t("inventory.projects"), cell: (w) => <span className="ws-num">{projectCount(w.id)}</span> },
    { key: "concurrency", header: t("inventory.concurrency"), cell: (w) => <span className="ws-num">{w.maxConcurrency ?? "—"}</span> },
    { key: "quota", header: t("inventory.quota"), cell: (w) => <QuotaCell w={w} /> },
  ];

  return (
    <div className="ws-admin">
      <PageHeader
        title={t("title")}
        subtitle={t("inventory.description")}
        actions={can(me, "workspace:create") ? newButton : undefined}
      />

      {state.kind !== "ready" ? (
        <StateView
          state={state}
          inline
          title={t("inventory.emptyTitle")}
          actions={can(me, "workspace:create") ? newButton : undefined}
        />
      ) : (
        <>
          <div className="ws-kpis">
            <div className="ws-kpi"><div className="k">{t("title")}</div><div className="v">{workspaces.length}<span className="sub">{t("inventory.archivedCount", { count: archivedCount })}</span></div></div>
            <div className="ws-kpi"><div className="k">{t("inventory.projects")}</div><div className="v">{projects.length}<span className="sub">{t("inventory.projectsAcross")}</span></div></div>
            <div className="ws-kpi"><div className="k">{t("inventory.concurrency")}</div><div className="v">{totalConcurrency || "—"}<span className="sub">{t("inventory.totalSlots")}</span></div></div>
            <div className="ws-kpi"><div className="k">{t("inventory.storageQuota")}</div><div className="v">{totalQuota ? fmtBytes(totalQuota) : "—"}<span className="sub">{t("inventory.provisioned")}</span></div></div>
          </div>

          <SegmentedControl
            ariaLabel={t("inventory.filter")}
            value={filter}
            onChange={(v) => setFilter(v as Filter)}
            segments={segments.map((s) => ({ value: s.value, label: <>{s.label} <span className="ws-tab-n">{s.count}</span></> }))}
          />

          <div className="ptable-wrap">
            <DataTable
              columns={columns}
              rows={shown}
              rowKey={(w) => w.id}
              rowHref={(w) => `/admin/workspaces/${encodeURIComponent(w.id)}`}
              rowLabel={(w) => w.name}
              rowActions={(w) => (
                <Link to={`/w/${encodeURIComponent(w.slug)}`} className="ws-enter" aria-label={t("inventory.enter", { name: w.name })} title={t("inventory.enterTitle")}>
                  <ArrowRight className="icon" aria-hidden="true" />
                </Link>
              )}
              ariaLabel={t("title")}
              state={resolveState({
                isLoading: false,
                error: null,
                isEmpty: shown.length === 0,
                isFiltered: filter !== "all",
                messages: { noMatch: t("inventory.noFiltered", { filter: filter === "all" ? "" : t(`inventory.${filter}` as "inventory.active").toLocaleLowerCase() }) },
              })}
            />
          </div>
        </>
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
