/**
 * Workspace-scoped Runs index: a real, paginated run history for
 * one workspace. Filters live in the URL search params so an operational view is
 * shareable; pagination is cursor-based off the scoped API. Run rows link to the
 * workspace-qualified run detail.
 *
 * Built on the shared design-system primitives — `PageHeader` + `FilterBar`
 * (URL-param state via `useFilterParams`) + `DataTable` (semantic table with the
 * accessible stretched-row-link model and the shared mobile card mode) + `StatusText`.
 */
import { useSearchParams } from "react-router-dom";
import "../../styles/runs.css";
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { useWorkspaceProjectsQuery, useWorkspaceRunsQuery } from "../../shared/lib/query";
import { useFilterParams } from "../../shared/lib/use-filter-params";
import { StatusText } from "../../shared/ui/Pill";
import { runStatusFilterOptions } from "../../shared/ui/status";
import { Button } from "../../shared/ui/Button";
import { Select } from "../../shared/ui/Select";
import { PageHeader } from "../../shared/ui/PageHeader";
import { FilterBar } from "../../shared/ui/FilterBar";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { resolveState } from "../../shared/ui/StateView";
import { fmtAgo, fmtDur, fmtTime, runIdLabel, tailTrunc } from "../../shared/lib/util";
import type { RunSummaryDto } from "@flowwright/api-contract";
import { useTranslation } from "react-i18next";

// Status filter options (our run statuses, labelled the Signal way — matches the
// dashboard's status picker).
export function WorkspaceRunsPage(): JSX.Element {
  const { t } = useTranslation("runs");
  const ws = useWorkspaceContext();
  const base = `/w/${encodeURIComponent(ws.slug)}`;
  const [params] = useSearchParams();
  const filters = useFilterParams(["projectId", "status"], { resetKeys: ["cursor"] });
  const projectId = filters.get("projectId");
  const status = filters.get("status");
  const statusOptions = [{ value: "", label: t("filters.anyStatus") }, ...runStatusFilterOptions(t)];
  // `cursor` is pagination state, not a filter, so it lives outside useFilterParams.
  const cursor = params.get("cursor") ?? undefined;

  const projects = useWorkspaceProjectsQuery(ws.id).data?.items ?? [];
  const runs = useWorkspaceRunsQuery(ws.id, {
    ...(cursor ? { cursor } : {}),
    ...(projectId ? { projectId } : {}),
    ...(status ? { status } : {}),
  });

  const goCursor = (value: string | null): void => filters.set("cursor", value ?? "");

  const rows = runs.data?.items ?? [];
  const projectName = (id: string | null): string => projects.find((p) => p.id === id)?.name ?? (id ?? "—");
  const anyFilter = filters.active || cursor !== undefined;

  const projectOpts = [
    { value: "", label: t("filters.allProjects") },
    ...projects.map((p) => ({ value: p.id, label: p.name })),
  ];

  const columns: Column<RunSummaryDto>[] = [
    { key: "status", header: t("columns.status"), cell: (r) => <StatusText status={r.status} /> },
    { key: "run", header: t("columns.run"), primary: true, cell: (r) => <span className="run-id">{runIdLabel(r)}</span> },
    { key: "pipeline", header: t("columns.pipeline"), cell: (r) => <span className="dt-title">{r.pipeline}</span> },
    { key: "project", header: t("columns.project"), cell: (r) => <span className="dt-muted">{projectName(r.projectId)}</span> },
    { key: "branch", header: t("columns.branch"), hideBelow: "tablet", cell: (r) => <span className="dt-muted">{r.gitBranch ?? "—"}</span> },
    { key: "trigger", header: t("columns.trigger"), hideBelow: "tablet", cell: (r) => <span className="dt-muted">{r.triggeredBy ?? "—"}</span> },
    { key: "started", header: t("columns.started"), cell: (r) => <span className="dt-muted" title={fmtTime(r.startedAt)}>{fmtAgo(r.startedAt)}</span> },
    { key: "duration", header: t("columns.duration"), align: "end", cell: (r) => <span className="gdur">{fmtDur(r.durationMs)}</span> },
    { key: "worker", header: t("columns.worker"), hideBelow: "tablet", cell: (r) => r.workerId ? <span className="dt-muted" title={r.workerId}>{tailTrunc(r.workerId)}</span> : <span className="dt-muted">—</span> },
  ];

  return (
    <div className="wrun">
      <PageHeader
        breadcrumbs={[{ label: ws.name, to: base }, { label: t("title") }]}
        title={t("title")}
        subtitle={t("subtitle", { workspace: ws.name })}
      />

      <FilterBar
        count={anyFilter ? t("shown", { count: rows.length }) : undefined}
        onReset={filters.reset}
        active={anyFilter}
      >
        <div className="sel-slot"><Select label={t("filters.project")} ariaLabel={t("filters.projectLabel")} placeholder={t("filters.allProjects")} searchable options={projectOpts} value={projectId} onChange={(v) => filters.set("projectId", v)} /></div>
        <div className="sel-slot sel-slot-sm"><Select label={t("filters.status")} ariaLabel={t("filters.statusLabel")} placeholder={t("filters.anyStatus")} options={statusOptions} value={status} onChange={(v) => filters.set("status", v)} /></div>
      </FilterBar>

      <div className="fcard" style={{ padding: rows.length === 0 ? undefined : 0 }}>
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id}
          rowHref={(r) => `${base}/runs/${encodeURIComponent(r.id)}`}
          rowLabel={(r) => `${r.pipeline} ${runIdLabel(r)}`}
          ariaLabel={t("workspaceLabel")}
          state={rows.length === 0 ? resolveState({ isLoading: runs.isLoading, error: runs.error, isEmpty: true, isFiltered: anyFilter, messages: { loading: t("loading"), empty: t("empty"), noMatch: t("noMatch"), error: t("loadError") } }) : undefined}
          emptyTitle={t("emptyTitle")}
        />
      </div>

      {(cursor || runs.data?.nextCursor) && (
        <div className="wrun-pager">
          {cursor && <Button variant="ghost" size="sm" onClick={() => goCursor(null)}>{t("firstPage")}</Button>}
          {runs.data?.nextCursor && <Button variant="secondary" size="sm" onClick={() => goCursor(runs.data.nextCursor)}>{t("next")}</Button>}
        </div>
      )}
    </div>
  );
}
