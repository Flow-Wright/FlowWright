/**
 * Workspace overview: "what needs attention in this workspace?" — name
 * and role context, headline metrics, recent runs, and the project list with a
 * contextual creation action. The avatar header and New-project action lead into
 * a stat-card row and carded detail sections.
 */
import { Plus } from "lucide-react";
import { Link } from "react-router-dom";
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { useWorkspaceMetricsQuery, useWorkspaceRunsQuery } from "../../shared/lib/query";
import { roleLabel } from "./WorkspacesPage";
import { ProjectsSection, Section } from "./sections";
import { StatusText } from "../../shared/ui/Pill";
import { Button } from "../../shared/ui/Button";
import { DataTable } from "../../shared/ui/DataTable";
import { EmptyState } from "../../shared/ui/EmptyState";
import { fmtAgo, fmtDur, fmtTime, runIdLabel } from "../../shared/lib/util";
import { useTranslation } from "react-i18next";
import { initials } from "../../shared/lib/identity";

function MetricsCards({ workspaceId }: { workspaceId: string }): JSX.Element | null {
  const { t } = useTranslation("workspaces");
  const m = useWorkspaceMetricsQuery(workspaceId).data;
  if (!m) return null;
  return (
    <div className="wsd-kpis">
      <div className="wsd-kpi"><div className="k">{t("overview.success", { count: m.windowDays })}</div><div className="v">{m.successRate !== null ? `${m.successRate}%` : "—"}</div></div>
      <div className="wsd-kpi"><div className="k">{t("overview.runs24h")}</div><div className="v">{m.runs24h}</div></div>
      <div className="wsd-kpi"><div className="k">{t("overview.averageDuration")}</div><div className="v">{fmtDur(m.avgDurationMs)}</div></div>
      <div className="wsd-kpi"><div className="k">{t("overview.p95Duration")}</div><div className="v">{fmtDur(m.p95DurationMs)}</div></div>
    </div>
  );
}

function RecentRuns({ workspaceId, slug }: { workspaceId: string; slug: string }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const runs = useWorkspaceRunsQuery(workspaceId, { limit: 6 }).data?.items ?? [];
  const base = `/w/${encodeURIComponent(slug)}/runs`;
  return (
    <Section title={t("overview.recentRuns")} flush action={<Link className="ws-manage-link" to={base}>{t("overview.viewAll")}</Link>}>
      {runs.length === 0 ? (
        <EmptyState size="compact" title={t("overview.noRuns")} description={t("overview.noRunsDescription")} />
      ) : (
        <DataTable
          columns={[
            { key: "status", header: t("overview.status"), cell: (r) => <StatusText status={r.status} /> },
            { key: "run", header: t("overview.run"), primary: true, cell: (r) => <span className="run-id">{runIdLabel(r)}</span> },
            { key: "pipeline", header: t("overview.pipeline"), cell: (r) => <span className="dt-title">{r.pipeline}</span> },
            { key: "branch", header: t("overview.branch"), hideBelow: "tablet", cell: (r) => <span className="proj-sub">{r.gitBranch ?? "—"}</span> },
            { key: "started", header: t("overview.started"), cell: (r) => <span className="proj-sub" title={fmtTime(r.startedAt)}>{fmtAgo(r.startedAt)}</span> },
            { key: "dur", header: t("overview.duration"), align: "end", cell: (r) => <span className="proj-sub">{fmtDur(r.durationMs)}</span> },
          ]}
          rows={runs}
          rowKey={(r) => r.id}
          rowHref={(r) => `${base}/${encodeURIComponent(r.id)}`}
          rowLabel={(r) => `${r.pipeline} ${runIdLabel(r)}`}
          ariaLabel={t("overview.recentRuns")}
        />
      )}
    </Section>
  );
}

export function WorkspaceOverviewPage(): JSX.Element {
  const { t } = useTranslation("workspaces");
  const ws = useWorkspaceContext();
  return (
    <div className="wsd">
      <div className="wsd-head">
        <span className="wsd-avatar" aria-hidden="true">{initials(ws.name)}</span>
        <div className="wsd-head-main">
          <div className="wsd-title-row">
            <h1 className="wsd-title">{ws.name}</h1>
            <code className="wsd-slug">{ws.slug}</code>
            <span className="badge">{roleLabel(ws.role)}</span>
            {ws.archived && <span className="badge">{t("archived")}</span>}
          </div>
          <p className="wsd-sub">{t("overview.subtitle")}</p>
        </div>
        {ws.capabilities.createProject && (
          <Button variant="primary" to={`/w/${encodeURIComponent(ws.slug)}/projects/new`}><Plus className="icon" aria-hidden="true" /> {t("overview.newProject")}</Button>
        )}
      </div>

      <MetricsCards workspaceId={ws.id} />

      <div className="wsd-col" style={{ marginTop: 4 }}>
        <RecentRuns workspaceId={ws.id} slug={ws.slug} />
        {/* The page header already carries the primary New-project CTA. */}
        <ProjectsSection workspace={ws} createAction={false} />
      </div>
    </div>
  );
}
