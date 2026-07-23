/** Full notification inbox at /notifications: filterable, cursor-paged list. */
import { Link } from "react-router-dom";
import { Archive, Check, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { NotificationDto } from "@flowwright/api-contract";
import { useInboxQuery, useInboxPatchMutation } from "../../shared/lib/query";
import { useFilterParams } from "../../shared/lib/use-filter-params";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { Dot } from "../../shared/ui/Pill";
import { resolveState } from "../../shared/ui/StateView";
import { Button } from "../../shared/ui/Button";
import { Select } from "../../shared/ui/Select";
import { PageHeader } from "../../shared/ui/PageHeader";
import { FilterBar } from "../../shared/ui/FilterBar";
import { formatRelativeTime } from "../../i18n/format";
import { notifBody, notifTitle } from "./render";

// Map notification severity onto the shared status-dot colours (.dot.*), so the
// inbox uses the same status vocabulary as the runs/projects tables.
const SEVERITY_STATUS: Record<string, string> = { success: "success", error: "failed", warning: "cancelled" };

export function InboxPage(): JSX.Element {
  const { t } = useTranslation(["notifications", "common"]);
  const filters = useFilterParams(["category"]);
  const category = filters.get("category") ?? "";
  const inbox = useInboxQuery({ ...(category !== "" ? { category } : {}) });
  const patch = useInboxPatchMutation();

  const rows = inbox.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = category !== "";
  const state = resolveState({
    isLoading: inbox.isLoading,
    error: inbox.error,
    isEmpty: rows.length === 0,
    isFiltered: filtered,
    messages: { empty: t("inbox.emptyDescription") },
  });

  const columns: Column<NotificationDto>[] = [
    { key: "severity", header: "", cell: (n) => <Dot status={SEVERITY_STATUS[n.severity] ?? ""} /> },
    {
      key: "title",
      header: t("inbox.notification"),
      primary: true,
      cell: (n) => (
        <>
          <span className="dt-title">
            {n.actionType === "run" && n.actionTarget !== null
              ? <Link to={`/runs/${encodeURIComponent(n.actionTarget)}`} onClick={() => { if (n.readAt === null) patch.mutate({ id: n.id, body: { read: true } }); }}>{notifTitle(n)}</Link>
              : notifTitle(n)}
          </span>
          <div className="dt-muted">{notifBody(n)}</div>
        </>
      ),
    },
    { key: "category", header: t("inbox.category"), hideBelow: "tablet", cell: (n) => <span className="dt-muted">{t(`categories.${n.category}` as "categories.run", { defaultValue: n.category })}</span> },
    { key: "time", header: t("inbox.when"), align: "end", cell: (n) => <span className="dt-muted">{formatRelativeTime(n.createdAt)}</span> },
  ];

  return (
    <div>
      <PageHeader title={t("inbox.title")} subtitle={t("inbox.subtitle")} />

      <FilterBar
        count={filters.active ? t("inbox.shown", { count: rows.length }) : undefined}
        onReset={filters.reset}
        active={filters.active}
      >
        <div className="sel-slot">
          <Select
            ariaLabel={t("inbox.categoryFilter")}
            label={t("inbox.category").toLocaleLowerCase()}
            placeholder={t("inbox.allCategories")}
            value={category === "" ? null : category}
            onChange={(v) => filters.set("category", v === category ? "" : v)}
            options={[
              { value: "", label: t("inbox.allCategories") },
              { value: "run", label: t("categories.run") },
              { value: "membership", label: t("categories.membership") },
              { value: "security", label: t("categories.security") },
            ]}
          />
        </div>
      </FilterBar>

      <div className="fcard" style={{ padding: rows.length === 0 ? undefined : 0 }}>
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(n) => n.id}
        state={state}
        emptyTitle={t("inbox.emptyTitle")}
        ariaLabel={t("inbox.title")}
        rowClassName={(n) => (n.readAt === null ? "unread" : "")}
        rowActions={(n) => (
          <>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={n.readAt === null ? t("inbox.markRead") : t("inbox.markUnread")}
              title={n.readAt === null ? t("inbox.markRead") : t("inbox.markUnread")}
              disabled={patch.isPending}
              onClick={() => patch.mutate({ id: n.id, body: { read: n.readAt === null } })}
            >
              {n.readAt === null ? <Check className="icon" aria-hidden="true" /> : <Undo2 className="icon" aria-hidden="true" />}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t("inbox.archive")}
              title={t("inbox.archive")}
              disabled={patch.isPending}
              onClick={() => patch.mutate({ id: n.id, body: { archived: true } })}
            >
              <Archive className="icon" aria-hidden="true" />
            </Button>
          </>
        )}
      />
      </div>

      {inbox.hasNextPage && (
        <div className="inbox-more">
          <Button variant="secondary" onClick={() => void inbox.fetchNextPage()} loading={inbox.isFetchingNextPage} disabled={inbox.isFetchingNextPage}>
            {t("inbox.loadMore")}
          </Button>
        </div>
      )}
    </div>
  );
}
