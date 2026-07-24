/**
 * Project overview with a two-column
 * layout — Configuration + recent Runs table on the left, a Health rail on the
 * right. Health (success over 7d, average duration, last run) is derived from the
 * recent runs the page already loads, so it needs no extra endpoint.
 */
import { Link } from "react-router-dom";
import { useProjectOutlet } from "./ProjectLayout";
import { useWorkspaceRunsQuery } from "../../shared/lib/query";
import { StatusText } from "../../shared/ui/Pill";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { EmptyState } from "../../shared/ui/EmptyState";
import { fmtAgo, fmtDur, fmtTime, midTrunc, runIdLabel } from "../../shared/lib/util";
import { TriggerActor } from "../../shared/ui/TriggerActor";
import { runRef } from "../../shared/lib/run-ref";
import type { RunSummaryDto } from "@flowwright/api-contract";
import { useTranslation } from "react-i18next";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function ProjectOverviewPage(): JSX.Element {
  const { t } = useTranslation("projects");
  const { project, workspaceId, workspaceSlug } = useProjectOutlet();
  const allRuns = useWorkspaceRunsQuery(workspaceId, { projectId: project.id, limit: 50 }).data?.items ?? [];
  const runs = allRuns.slice(0, 8);
  const runsBase = `/w/${encodeURIComponent(workspaceSlug)}/runs`;
  const projRuns = `/w/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(project.slug ?? project.id)}/runs`;
  const runHref = (r: RunSummaryDto): string =>
    r.runNumber != null ? `${projRuns}/${r.runNumber}` : `${runsBase}/${encodeURIComponent(r.id)}`;
  const runLabel = runIdLabel;
  const stripRepo = project.repo.replace(/^https?:\/\//, "").replace(/\.git$/, "");

  // Health, derived from the loaded runs (no extra request).
  const now = Date.now();
  const weekTerminal = allRuns.filter((r) => r.startedAt >= now - WEEK_MS && (r.status === "success" || r.status === "failed"));
  const success7d = weekTerminal.length > 0 ? Math.round((weekTerminal.filter((r) => r.status === "success").length / weekTerminal.length) * 100) : null;
  const durRuns = allRuns.filter((r) => (r.status === "success" || r.status === "failed") && r.durationMs !== null);
  const avgDur = durRuns.length > 0 ? Math.round(durRuns.reduce((a, r) => a + (r.durationMs ?? 0), 0) / durRuns.length) : null;
  const lastRun = allRuns[0] ?? null;
  const rateClass = success7d === null ? "" : success7d >= 90 ? "ok" : success7d >= 75 ? "warn" : "bad";
  const recentColumns: Column<RunSummaryDto>[] = [
    { key: "status", header: t("runs.status"), cell: (r) => <StatusText status={r.status} /> },
    { key: "run", header: t("runs.run"), primary: true, cell: (r) => <span className="run-id">{runLabel(r)}</span> },
    { key: "branch", header: t("runs.branch"), hideBelow: "tablet", cell: (r) => <span className="pd-run-meta">{runRef(r).label}</span> },
    { key: "trigger", header: t("runs.trigger"), hideBelow: "tablet", cell: (r) => r.triggeredBy ? <TriggerActor triggeredBy={r.triggeredBy} className="pd-run-meta" /> : <span className="pd-run-meta">—</span> },
    { key: "started", header: t("runs.started"), cell: (r) => <span className="pd-run-meta" title={fmtTime(r.startedAt)}>{fmtAgo(r.startedAt)}</span> },
    { key: "dur", header: t("runs.duration"), align: "end", cell: (r) => <span className="pd-run-meta">{fmtDur(r.durationMs)}</span> },
  ];

  return (
    <div className="proj-cols">
      <div className="proj-main">
        <div className="pd-sec-label">{t("overview.configuration")}</div>
        <div className="pd-card pd-rows">
          <div className="pd-row"><span className="k">{t("overview.repository")}</span><span className="v" title={project.repo}>{midTrunc(stripRepo, 56)}</span></div>
          <div className="pd-row"><span className="k">{t("overview.pipelineFile")}</span><span className="v accent">{project.file}</span></div>
          <div className="pd-row"><span className="k">{t("overview.schedule")}</span><span className="v">{project.schedule ?? "—"}</span></div>
          <div className="pd-row"><span className="k">{t("overview.setup")}</span><span className="v">{project.setup ?? "—"}</span></div>
        </div>

        <div className="pd-sec-label pd-sec-label--row">
          <span>{t("overview.recentRuns")}</span>
          <Link className="pd-sec-link" to={projRuns}>{t("overview.allRuns")}</Link>
        </div>
        {runs.length === 0 ? (
          <div className="pd-card"><EmptyState size="compact" title={t("overview.noRuns")} description={t("overview.noRunsDescription")} /></div>
        ) : (
          <div className="pd-card pd-card--flush">
            <DataTable
              columns={recentColumns}
              rows={runs}
              rowKey={(r) => r.id}
              rowHref={runHref}
              rowLabel={runLabel}
              ariaLabel={t("overview.recentRuns")}
            />
          </div>
        )}
      </div>

      <aside className="proj-rail">
        <div className="pd-card">
          <div className="pd-card-head">{t("overview.health")}</div>
          <div className="pd-card-body">
            <div className="pd-row"><span className="k">{t("overview.success7d")}</span><span className={`v mono ${rateClass}`}>{success7d !== null ? `${success7d}%` : "—"}</span></div>
            <div className="pd-row"><span className="k">{t("overview.averageDuration")}</span><span className="v mono">{avgDur !== null ? fmtDur(avgDur) : "—"}</span></div>
            <div className="pd-row"><span className="k">{t("overview.lastRun")}</span><span className="v mono">{lastRun ? fmtAgo(lastRun.finishedAt ?? lastRun.startedAt) : "—"}</span></div>
          </div>
        </div>
      </aside>
    </div>
  );
}
