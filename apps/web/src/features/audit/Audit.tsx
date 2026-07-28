import { Download } from "lucide-react";
import { useAuditQuery } from "../../shared/lib/query";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { Select } from "../../shared/ui/Select";
import { Button } from "../../shared/ui/Button";
import { PageHeader } from "../../shared/ui/PageHeader";
import { FilterBar, SegmentedControl } from "../../shared/ui/FilterBar";
import { DataList } from "../../shared/ui/DataList";
import { useTranslation } from "react-i18next";
import {
  AuditEventRow,
  exportAuditCsv,
  useAuditFilters,
  type AuditCategory,
} from "./audit-shared";

/** Immutable audit log: who did what, to what, and when. Admin-only on the server. */
export function Audit(): JSX.Element {
  const { t } = useTranslation("audit");
  const auditQuery = useAuditQuery();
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
      loading: t("loading"),
      unauthorized: t("unauthorized"),
      forbidden: t("forbidden"),
      error: t("loadError"),
      empty: t("empty"),
    },
  });

  return (
    <div className="audit-page">
      <PageHeader
        breadcrumbs={[
          { label: t("admin"), to: "/admin" },
          { label: t("title") },
        ]}
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          <Button
            variant="secondary"
            onClick={() => exportAuditCsv(filtered)}
            disabled={filtered.length === 0}
          >
            <Download className="icon" aria-hidden="true" /> {t("exportCsv")}
          </Button>
        }
      />

      {state.kind !== "ready" ? (
        <StateView state={state} inline title={t("emptyTitle")} />
      ) : (
        <>
          <FilterBar
            search={{
              value: query,
              onChange: setQuery,
              placeholder: t("filterSearch"),
              ariaLabel: t("filterLog"),
            }}
          >
            <div className="audit-filter-select">
              <Select
                ariaLabel={t("filterAction")}
                placeholder={t("allActions")}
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
                ariaLabel={t("filterActor")}
                placeholder={t("allUsers")}
                searchable
                options={actorOpts}
                value={actor}
                onChange={setActor}
              />
            </div>
            <span className="audit-count">
              {filtered.length !== events.length
                ? t("countFiltered", {
                    count: filtered.length,
                    total: events.length,
                  })
                : t("countAll", { count: filtered.length })}
            </span>
          </FilterBar>

          <SegmentedControl
            ariaLabel={t("categoriesLabel")}
            segments={visibleCategories.map((value) => ({
              value,
              label: categoryLabels[value],
            }))}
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
                messages: { noMatch: t("noMatch") },
              })}
              inline
            />
          ) : (
            <div className="audit-log" aria-label={t("eventsLabel")}>
              {groups.map((group) => (
                <section
                  className="audit-day"
                  key={group.key}
                  aria-label={group.label}
                >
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
                {t("loadMore")}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
