/**
 * Projects index — the workspace sidebar's "Projects" destination. A header + a
 * table of the workspace's projects (status · name · repository · last run ·
 * success), each row linking to the project.
 *
 * Built on the shared design-system primitives: `PageHeader` + `FilterBar`
 * (URL-param search via `useFilterParams`) + `DataTable` (accessible whole-row
 * link + shared mobile card mode) + `Dot`/`StatusText`.
 */
import { Plus, GitBranch, Sparkles } from "lucide-react";
import { useConfigQuery, useMeQuery, useWorkspaceProjectsQuery } from "../../shared/lib/query";
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { useFilterParams } from "../../shared/lib/use-filter-params";
import { useDebouncedValue } from "../../shared/lib/use-debounced-value";
import { PageHeader } from "../../shared/ui/PageHeader";
import { FilterBar } from "../../shared/ui/FilterBar";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { Dot, StatusText } from "../../shared/ui/Pill";
import { Button } from "../../shared/ui/Button";
import { resolveState } from "../../shared/ui/StateView";
import { fmtAgo } from "../../shared/lib/util";
import type { ProjectWithStatusDto } from "@flowwright/api-contract";
import { useTranslation } from "react-i18next";

const stripRepo = (repo: string): string => repo.replace(/^https?:\/\//, "").replace(/\.git$/, "");

/** Colour band for a success-rate percentage. */
function rateClass(rate: number): string {
  if (rate >= 90) return "ok";
  if (rate >= 75) return "warn";
  return "bad";
}

export function ProjectsPage(): JSX.Element {
  const { t } = useTranslation("projects");
  const workspace = useWorkspaceContext();
  const me = useMeQuery().data;
  const config = useConfigQuery().data;
  // Discreet, one-time affordance to reopen the getting-started wizard from the
  // empty state — admins only, and only until it's been dismissed instance-wide.
  const showSetupHint = me?.role === "admin" && config?.onboardingDismissed !== true;
  const base = `/w/${encodeURIComponent(workspace.slug)}`;
  const filters = useFilterParams(["q"]);
  const search = filters.get("q");
  const debouncedSearch = useDebouncedValue(search);
  const query = useWorkspaceProjectsQuery(workspace.id, { query: debouncedSearch, archived: false });
  const projects = query.data?.items ?? [];

  const columns: Column<ProjectWithStatusDto>[] = [
    {
      key: "name",
      header: t("project"),
      primary: true,
      cell: (p) => (
        <span className="pt-name">
          <Dot status={p.lastRun?.status ?? ""} />
          <span className="ellip">{p.name}</span>
          {p.archived && <span className="pt-arch">{t("archived")}</span>}
        </span>
      ),
    },
    { key: "repo", header: t("list.repository"), hideBelow: "tablet", cell: (p) => <span className="dt-muted ellip">{stripRepo(p.repo)}</span> },
    {
      key: "lastRun",
      header: t("list.lastRun"),
      cell: (p) =>
        p.lastRun ? (
          <span className="pt-last">
            <StatusText status={p.lastRun.status} />
            {p.lastRun.finishedAt !== null && <span className="pt-ago">{fmtAgo(p.lastRun.finishedAt)}</span>}
          </span>
        ) : (
          <span className="dt-muted">{t("list.never")}</span>
        ),
    },
    {
      key: "success",
      header: t("list.success"),
      align: "end",
      cell: (p) =>
        p.successRate != null ? <span className={`pt-success ${rateClass(p.successRate)}`}>{p.successRate}%</span> : <span className="dt-muted">—</span>,
    },
  ];

  return (
    <div className="proj-index">
      <PageHeader
        title={t("title")}
        subtitle={t("list.subtitle", { workspace: workspace.name })}
        actions={
          workspace.capabilities.createProject ? (
            <Button variant="primary" to={`${base}/projects/new`}>
              <Plus className="icon" aria-hidden="true" /> {t("new")}
            </Button>
          ) : undefined
        }
      />

      <FilterBar
        search={{ value: search, onChange: (v) => filters.set("q", v), placeholder: t("list.search"), ariaLabel: t("list.search") }}
      />

      <div className="ptable-wrap">
        <DataTable
          columns={columns}
          rows={projects}
          rowKey={(p) => p.id}
          rowHref={(p) => `${base}/projects/${encodeURIComponent(p.slug ?? p.id)}`}
          rowLabel={(p) => p.name}
          ariaLabel={t("title")}
          state={resolveState({
            isLoading: query.isLoading,
            error: query.error,
            isEmpty: projects.length === 0,
            isFiltered: search !== "",
            messages: { loading: t("list.loading"), empty: t("list.empty"), noMatch: t("list.noMatch"), error: t("list.loadError") },
          })}
          emptyTitle={t("list.emptyTitle")}
          emptyActions={
            workspace.capabilities.createProject || showSetupHint ? (
              <>
                {workspace.capabilities.createProject && (
                  <>
                    <Button variant="primary" to={`${base}/projects/new`}><Plus className="icon" aria-hidden="true" /> {t("new")}</Button>
                    <Button variant="secondary" to={`${base}/integrations`}><GitBranch className="icon" aria-hidden="true" /> {t("list.importGit")}</Button>
                  </>
                )}
                {showSetupHint && (
                  <Button variant="ghost" to="/getting-started"><Sparkles className="icon" aria-hidden="true" /> {t("list.setupInstance")}</Button>
                )}
              </>
            ) : undefined
          }
        />
      </div>
    </div>
  );
}
