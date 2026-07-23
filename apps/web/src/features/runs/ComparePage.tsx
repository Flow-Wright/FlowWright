import { Navigate, useParams, useSearchParams } from "react-router-dom";
import type { RunComparisonDto, StageComparisonDto } from "@flowwright/api-contract";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useProjectQuery, useRunComparisonQuery } from "../../shared/lib/query";
import { fmtDur, runIdLabel } from "../../shared/lib/util";
import { useOptionalWorkspace } from "../../shared/lib/workspace-context";
import { StatusText } from "../../shared/ui/Pill";
import { Button } from "../../shared/ui/Button";
import { PageHeader } from "../../shared/ui/PageHeader";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { StateView, resolveState } from "../../shared/ui/StateView";
import { useTranslation } from "react-i18next";

function fmtDelta(ms: number | null): string {
  if (ms === null) return "—";
  if (ms === 0) return "±0";
  return `${ms > 0 ? "+" : "−"}${fmtDur(Math.abs(ms))}`;
}

export function ComparePage(): JSX.Element {
  const { runId } = useParams();
  const [params] = useSearchParams();
  const against = params.get("against") ?? undefined;
  if (!runId) return <Navigate to="/runs" replace />;
  return <Comparison runId={runId} against={against} />;
}

function Comparison({ runId, against }: { runId: string; against: string | undefined }): JSX.Element {
  const { t } = useTranslation("runs");
  // Slug comes from the route (`/w/:workspaceSlug/runs/...`); compare links stay
  // inside the workspace. Falls back to the global path when rendered unscoped.
  const { workspaceSlug } = useParams();
  const workspace = useOptionalWorkspace();
  const wsBase = workspaceSlug ? `/w/${encodeURIComponent(workspaceSlug)}` : "";
  const runBase = wsBase ? `${wsBase}/runs` : "/runs";
  const wsCrumb = workspaceSlug ? [{ label: workspace?.name ?? workspaceSlug, to: wsBase }] : [];
  const query = useRunComparisonQuery(runId, against);
  // The project crumb only renders workspace-scoped, so skip the fetch otherwise.
  const project = useProjectQuery(workspaceSlug ? query.data?.target.projectId ?? "" : "").data?.project;
  const projectCrumb = workspaceSlug && project ? [{ label: project.name, to: `${wsBase}/projects/${encodeURIComponent(project.slug)}` }] : [];

  const backTo = `${runBase}/${encodeURIComponent(runId)}`;
  const backAction = (
    <Button variant="secondary" to={backTo}><ArrowLeft className="icon" aria-hidden="true" /> {t("compare.back")}</Button>
  );

  if (query.isLoading || query.error) {
    // 404 = there's no earlier successful run to use as a baseline (a normal,
    // friendly outcome, not an error).
    const state = resolveState({
      isLoading: query.isLoading,
      error: query.error,
      messages: {
        loading: t("compare.loading"),
        notFound: t("compare.notFound"),
        error: t("compare.loadError"),
      },
    });
    return (
      <div className="cmp">
        <PageHeader breadcrumbs={[...wsCrumb, { label: t("title"), to: runBase }, { label: runId, to: backTo }, { label: t("compare.title") }]} title={t("compare.title")} actions={backAction} />
        <StateView state={state} inline />
      </div>
    );
  }
  const cmp = query.data as RunComparisonDto;
  const changed = cmp.stages.filter((s) => s.change !== "unchanged");

  const columns: Column<StageComparisonDto>[] = [
    { key: "stage", header: t("compare.stage"), primary: true, cell: (s) => <span className="dt-title ellip">{s.name}</span> },
    { key: "change", header: t("compare.change"), cell: (s) => <span className={`change-badge c-${s.change}`}>{t(`compare.changes.${s.change}` as "compare.changes.added")}</span> },
    {
      key: "status",
      header: t("compare.status"),
      cell: (s) => (
        <>
          {s.baseStatus ? <StatusText status={s.baseStatus} /> : <span className="dimtext">—</span>}
          {s.change === "status-changed" && <> <ArrowRight className="icon-inline" style={{ color: "var(--fainter)" }} aria-hidden="true" /> <StatusText status={s.targetStatus ?? ""} /></>}
        </>
      ),
    },
    {
      key: "duration",
      header: t("compare.duration"),
      align: "end",
      cell: (s) => (
        <span className="gdur">
          {fmtDur(s.baseDurationMs)} <ArrowRight className="icon-inline" aria-hidden="true" /> {fmtDur(s.targetDurationMs)}
          {s.durationDeltaMs !== null && s.durationDeltaMs !== 0 && <span className="proj-sub"> ({fmtDelta(s.durationDeltaMs)})</span>}
        </span>
      ),
    },
  ];

  return (
    <div className="cmp">
      <PageHeader breadcrumbs={[...wsCrumb, ...projectCrumb, { label: t("title"), to: runBase }, { label: `${cmp.target.pipeline} ${runIdLabel(cmp.target)}`, to: `${runBase}/${encodeURIComponent(cmp.target.id)}` }, { label: t("compare.title") }]} title={t("compare.title")} actions={backAction} />

      <div className="cmp-summary">
        <div className="cmp-summary-row">
          <span className="gtable-mono" title={cmp.base.id}>{runIdLabel(cmp.base)}</span> <StatusText status={cmp.base.status} />
          <ArrowRight className="icon" style={{ color: "var(--fainter)" }} aria-hidden="true" />
          <span className="gtable-mono" style={{ color: "var(--sg-bright)" }} title={cmp.target.id}>{runIdLabel(cmp.target)}</span> <StatusText status={cmp.target.status} />
          <span style={{ marginLeft: "auto", color: "var(--dim)" }}>
            {t("compare.total")} <span style={{ color: "var(--text)" }}>{fmtDur(cmp.base.durationMs)}</span> <ArrowRight className="icon-inline" aria-hidden="true" /> <span style={{ color: "var(--text)" }}>{fmtDur(cmp.target.durationMs)}</span> ({fmtDelta(cmp.durationDeltaMs)})
          </span>
        </div>
        <div className="cmp-summary-note">{t("compare.note", { pipeline: cmp.target.pipeline, target: runIdLabel(cmp.target) })}{cmp.target.gitBranch ? ` (${cmp.target.gitBranch})` : ""}</div>
      </div>

      <div className="section-title">{t("compare.stageChanges", { count: changed.length })}</div>
      <DataTable
        columns={columns}
        rows={cmp.stages}
        rowKey={(s) => s.stageId}
        rowClassName={(s) => `${s.change === "unchanged" ? "dim" : ""} ${s.change === "status-changed" ? "row-fail" : ""}`}
        ariaLabel={t("compare.stageChanges", { count: changed.length })}
      />
    </div>
  );
}
