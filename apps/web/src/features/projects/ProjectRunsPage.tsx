/** Project runs: the full project-filtered run history (scoped API), narrowable by branch/PR.
 * A branch filter + clickable ref chips let you jump to a single branch's or PR's runs. */
import { useProjectOutlet } from "./ProjectLayout";
import { useProjectBranchesQuery, useWorkspaceRunsQuery } from "../../shared/lib/query";
import { useFilterParams } from "../../shared/lib/use-filter-params";
import { resolveState } from "../../shared/ui/StateView";
import { StatusText } from "../../shared/ui/Pill";
import { Select } from "../../shared/ui/Select";
import { FilterBar } from "../../shared/ui/FilterBar";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { fmtAgo, fmtDur, fmtTime, runIdLabel, tailTrunc } from "../../shared/lib/util";
import { TriggerActor } from "../../shared/ui/TriggerActor";
import { runRef } from "../../shared/lib/run-ref";
import type { RunSummaryDto } from "@flowwright/api-contract";
import { useTranslation } from "react-i18next";

export function ProjectRunsPage(): JSX.Element {
  const { t } = useTranslation("projects");
  const { project, workspaceId, workspaceSlug } = useProjectOutlet();
  // Ref filter lives in the URL (branch | changeNumber) so a branch view is shareable and the
  // Branches tab can deep-link into it.
  const filters = useFilterParams(["branch", "changeNumber"], { resetKeys: ["cursor"] });
  const branch = filters.get("branch");
  const changeNumber = filters.get("changeNumber");

  const branches = useProjectBranchesQuery(workspaceId, project.id).data ?? [];
  const query = useWorkspaceRunsQuery(workspaceId, {
    projectId: project.id,
    limit: 100,
    ...(branch ? { branch } : {}),
    ...(changeNumber ? { changeNumber: Number(changeNumber) } : {}),
  });
  const runs = query.data?.items ?? [];
  const runsBase = `/w/${encodeURIComponent(workspaceSlug)}/runs`;
  const projectRunsBase = `/w/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(project.slug ?? project.id)}/runs`;
  // Prefer the pretty, numbered per-project URL; fall back to the id URL for runs
  // that predate numbering (runNumber null).
  const runHref = (r: RunSummaryDto): string =>
    r.runNumber != null ? `${projectRunsBase}/${r.runNumber}` : `${runsBase}/${encodeURIComponent(r.id)}`;
  const runLabel = runIdLabel;

  // A single "ref" select drives both filter params: branches set `branch`, PRs set `changeNumber`.
  const refValue = changeNumber ? `pr:${changeNumber}` : branch ? `br:${branch}` : "";
  const refOptions = [
    { value: "", label: t("branches.allRefs") },
    ...branches.map((b) => ({ value: b.kind === "pull_request" ? `pr:${b.changeNumber}` : `br:${b.branch ?? b.ref}`, label: b.ref })),
  ];
  const selectRef = (value: string): void => {
    if (value.startsWith("pr:")) { filters.set("branch", ""); filters.set("changeNumber", value.slice(3)); }
    else if (value.startsWith("br:")) { filters.set("changeNumber", ""); filters.set("branch", value.slice(3)); }
    else filters.reset();
  };

  const columns: Column<RunSummaryDto>[] = [
    { key: "status", header: t("runs.status"), cell: (r) => <StatusText status={r.status} /> },
    { key: "run", header: t("runs.run"), primary: true, cell: (r) => <span className="run-id">{runLabel(r)}</span> },
    {
      key: "branch",
      header: t("runs.branch"),
      hideBelow: "tablet",
      cell: (r) => {
        const ref = runRef(r);
        if (ref.kind === "none") return <span className="pd-run-meta">—</span>;
        return (
          <button
            type="button"
            className="pt-chip pt-chip--action"
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); ref.branch !== undefined ? selectRef(`br:${ref.branch}`) : selectRef(`pr:${ref.changeNumber}`); }}
            title={t("branches.filterTo", { ref: ref.label })}
          >
            {ref.label}
          </button>
        );
      },
    },
    { key: "trigger", header: t("runs.trigger"), hideBelow: "tablet", cell: (r) => r.triggeredBy ? <TriggerActor triggeredBy={r.triggeredBy} className="pd-run-meta" /> : <span className="pd-run-meta">—</span> },
    { key: "started", header: t("runs.started"), cell: (r) => <span className="pd-run-meta" title={fmtTime(r.startedAt)}>{fmtAgo(r.startedAt)}</span> },
    { key: "dur", header: t("runs.duration"), align: "end", cell: (r) => <span className="pd-run-meta">{fmtDur(r.durationMs)}</span> },
    { key: "worker", header: t("runs.worker"), hideBelow: "tablet", cell: (r) => r.workerId ? <span className="pd-run-meta" title={r.workerId}>{tailTrunc(r.workerId)}</span> : <span className="pd-run-meta">—</span> },
  ];

  return (
    <>
      <FilterBar count={filters.active ? t("branches.shown", { count: runs.length }) : undefined} onReset={filters.reset} active={filters.active}>
        <div className="sel-slot"><Select label={t("branches.ref")} ariaLabel={t("branches.filterLabel")} placeholder={t("branches.allRefs")} searchable options={refOptions} value={refValue} onChange={selectRef} /></div>
      </FilterBar>
      <div className="pd-card pd-card--flush">
        <DataTable
          columns={columns}
          rows={runs}
          rowKey={(r) => r.id}
          rowHref={runHref}
          rowLabel={runLabel}
          ariaLabel={t("runs.label")}
          state={resolveState({ isLoading: query.isLoading, error: query.error, isEmpty: runs.length === 0, isFiltered: filters.active, messages: { loading: t("runs.loading"), empty: t("runs.empty"), noMatch: t("branches.noMatch"), error: t("runs.loadError") } })}
          emptyTitle={t("runs.emptyTitle")}
        />
      </div>
    </>
  );
}
