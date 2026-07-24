/** Project branches: one row per git branch / PR the project's runs have targeted, with its
 * latest run status — each row jumps to that ref's filtered runs. Restores the per-branch
 * visibility the old one-project-per-branch rows gave, under the single repo project. */
import { GitBranch, GitPullRequest } from "lucide-react";
import { useProjectOutlet } from "./ProjectLayout";
import { useProjectBranchesQuery } from "../../shared/lib/query";
import { resolveState } from "../../shared/ui/StateView";
import { StatusText } from "../../shared/ui/Pill";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { fmtAgo } from "../../shared/lib/util";
import type { ProjectBranchDto } from "@flowwright/api-contract";
import { useTranslation } from "react-i18next";

export function ProjectBranchesPage(): JSX.Element {
  const { t } = useTranslation("projects");
  const { project, workspaceId, workspaceSlug } = useProjectOutlet();
  const query = useProjectBranchesQuery(workspaceId, project.id);
  const branches = query.data ?? [];
  const runsBase = `/w/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(project.slug ?? project.id)}/runs`;

  const hrefFor = (b: ProjectBranchDto): string =>
    b.kind === "pull_request"
      ? `${runsBase}?changeNumber=${encodeURIComponent(String(b.changeNumber))}`
      : `${runsBase}?branch=${encodeURIComponent(b.branch ?? b.ref)}`;

  const columns: Column<ProjectBranchDto>[] = [
    {
      key: "ref",
      header: t("branches.ref"),
      primary: true,
      cell: (b) => (
        <span className="pt-chip">
          {b.kind === "pull_request" ? <GitPullRequest className="icon-inline" aria-hidden="true" /> : <GitBranch className="icon-inline" aria-hidden="true" />} {b.ref}
        </span>
      ),
    },
    { key: "status", header: t("branches.lastStatus"), cell: (b) => (b.lastRun ? <StatusText status={b.lastRun.status} /> : <span className="pd-run-meta">—</span>) },
    { key: "runs", header: t("branches.runs"), align: "end", cell: (b) => <span className="pd-run-meta">{b.total}</span> },
    { key: "last", header: t("branches.lastRun"), hideBelow: "tablet", cell: (b) => <span className="pd-run-meta">{fmtAgo(b.lastStartedAt)}</span> },
  ];

  return (
    <div className="pd-card pd-card--flush">
      <DataTable
        columns={columns}
        rows={branches}
        rowKey={(b) => b.ref}
        rowHref={hrefFor}
        rowLabel={(b) => b.ref}
        ariaLabel={t("branches.label")}
        state={resolveState({ isLoading: query.isLoading, error: query.error, isEmpty: branches.length === 0, messages: { loading: t("branches.loading"), empty: t("branches.empty"), error: t("branches.loadError") } })}
        emptyTitle={t("branches.emptyTitle")}
      />
    </div>
  );
}
