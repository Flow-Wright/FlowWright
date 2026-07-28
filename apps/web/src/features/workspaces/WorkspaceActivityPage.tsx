/** Workspace activity: the workspace-scoped audit trail, full parity with the admin audit log. */
import { Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { useWorkspaceAuditQuery } from "../../shared/lib/query";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { Select } from "../../shared/ui/Select";
import { Button } from "../../shared/ui/Button";
import { PageHeader } from "../../shared/ui/PageHeader";
import { FilterBar, SegmentedControl } from "../../shared/ui/FilterBar";
import { DataList } from "../../shared/ui/DataList";
import {
  AuditEventRow,
  exportAuditCsv,
  useAuditFilters,
  type AuditCategory,
} from "../audit/audit-shared";

export function WorkspaceActivityPage(): JSX.Element {
  const ws = useWorkspaceContext();
  const { t } = useTranslation("workspaces");
  const { t: tAudit } = useTranslation("audit");
  const auditQuery = useWorkspaceAuditQuery(ws.id, true);
  const events = auditQuery.data?.pages.flat() ?? [];
  const {
    query,
    setQuery,
    actor,
    setActor,
    actions,
    setActions,
    category,
    setCategory,
    actorOpts,
    actionOpts,
    visibleCategories,
    categoryLabels,
    filtered,
    groups,
  } = useAuditFilters(events);

  const state = resolveState({
    isLoading: auditQuery.isLoading,
    error: auditQuery.error,
    isEmpty: events.length === 0,
    messages: {
      loading: tAudit("loading"),
      unauthorized: tAudit("unauthorized"),
      forbidden: tAudit("forbidden"),
      error: tAudit("loadError"),
      empty: tAudit("empty"),
    },
  });

  return (
    <div className="audit-page">
      <PageHeader
        breadcrumbs={[{ label: ws.name, to: `/w/${encodeURIComponent(ws.slug)}` }, { label: t("activityPage.title") }]}
        title={t("activityPage.title")}
        subtitle={t("activityPage.subtitle")}
        actions={
          <Button
            variant="secondary"
            onClick={() => exportAuditCsv(filtered, `flowwright-audit-${ws.slug}.csv`)}
            disabled={filtered.length === 0}
          >
            <Download className="icon" aria-hidden="true" /> {tAudit("exportCsv")}
          </Button>
        }
      />

      {state.kind !== "ready" ? (
        <StateView state={state} inline title={tAudit("emptyTitle")} />
      ) : (
        <>
          <FilterBar
            search={{
              value: query,
              onChange: setQuery,
              placeholder: tAudit("filterSearch"),
              ariaLabel: tAudit("filterLog"),
            }}
          >
            <div className="audit-filter-select">
              <Select
                ariaLabel={tAudit("filterAction")}
                placeholder={tAudit("allActions")}
                searchable
                mono
                multi
                options={actionOpts}
                value={actions}
                onChange={setActions}
              />
            </div>
            <div className="audit-filter-select">
              <Select
                ariaLabel={tAudit("filterActor")}
                placeholder={tAudit("allUsers")}
                searchable
                options={actorOpts}
                value={actor}
                onChange={setActor}
              />
            </div>
            <span className="audit-count">
              {filtered.length !== events.length
                ? tAudit("countFiltered", { count: filtered.length, total: events.length })
                : tAudit("countAll", { count: filtered.length })}
            </span>
          </FilterBar>

          <SegmentedControl
            ariaLabel={tAudit("categoriesLabel")}
            segments={visibleCategories.map((value) => ({ value, label: categoryLabels[value] }))}
            value={category}
            onChange={(value) => setCategory(value as AuditCategory)}
          />

          {filtered.length === 0 ? (
            <StateView
              state={resolveState({
                isLoading: false,
                error: null,
                isEmpty: true,
                isFiltered: true,
                messages: { noMatch: tAudit("noMatch") },
              })}
              inline
            />
          ) : (
            <div className="audit-log" aria-label={tAudit("eventsLabel")}>
              {groups.map((group) => (
                <section className="audit-day" key={group.key} aria-label={group.label}>
                  <h2>{group.label}</h2>
                  <DataList
                    className="audit-day-list"
                    items={group.events}
                    itemKey={(event) => String(event.seq)}
                    renderItem={(event) => <AuditEventRow event={event} />}
                  />
                </section>
              ))}
            </div>
          )}

          {auditQuery.hasNextPage && (
            <div className="audit-more">
              <Button variant="secondary" onClick={() => void auditQuery.fetchNextPage()} loading={auditQuery.isFetchingNextPage} disabled={auditQuery.isFetchingNextPage}>
                {tAudit("loadMore")}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
