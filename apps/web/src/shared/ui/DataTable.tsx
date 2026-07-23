/**
 * The one tabular primitive. Renders a real semantic `<table>` (headers, rows,
 * cells) with a built-in mobile card mode — below `--bp-mobile` the CSS reflows
 * each row into a labelled card, so features stop hand-rolling horizontal-scroll,
 * in-row dual content, or duplicated desktop-table + mobile-cards DOM.
 *
 * Row interaction is one of two accessible models, never the mouse-only `onClick`
 * row:
 *   - `rowHref`    → the row's primary cell becomes a `<Link>` that is stretched
 *                    over the whole row via CSS, so the entire row is clickable AND
 *                    keyboard/screen-reader reachable (fixes the old a11y gap).
 *   - `rowActions` → in-cell controls in a trailing actions column (they sit above
 *                    the stretched link via z-index, so both can coexist).
 */
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { StateView, type ViewState } from "./StateView";

export interface Column<T> {
  key: string;
  header: React.ReactNode;
  cell: (row: T) => React.ReactNode;
  align?: "start" | "end" | "center";
  /** Hide this column below a breakpoint (data still shows in the mobile card). */
  hideBelow?: "mobile" | "tablet";
  /** Card label for this cell in mobile mode (defaults to `header` when a string). */
  mobileLabel?: string;
  /** Mark the row's primary cell — becomes the stretched row link under `rowHref`.
   * Defaults to the first column when unset. */
  primary?: boolean;
}

interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /** Whole-row navigation target — renders the primary cell as a stretched `<Link>`. */
  rowHref?: (row: T) => string;
  /** Accessible name for the row link (when the primary cell has decorative
   * sub-content like an id). Defaults to the primary cell's text. */
  rowLabel?: (row: T) => string;
  /** Trailing per-row action cluster (in-cell controls). */
  rowActions?: (row: T) => React.ReactNode;
  /** Extra class(es) for a row (e.g. dimmed / highlighted states). */
  rowClassName?: (row: T) => string;
  /** Non-ready state; when set and not `ready`, renders `StateView` instead of the table. */
  state?: ViewState | undefined;
  /** Heading for the empty/not-found "beaver moment" (upgrades it to the rich EmptyState). */
  emptyTitle?: string;
  /** CTA button(s) shown in the empty/not-found state. */
  emptyActions?: React.ReactNode;
  /** Accessible name for the table. */
  ariaLabel?: string;
  className?: string;
}

const alignClass = (align?: "start" | "end" | "center"): string =>
  align === "end" ? "dt-end" : align === "center" ? "dt-center" : "";

const labelOf = <T,>(col: Column<T>): string | undefined =>
  col.mobileLabel ?? (typeof col.header === "string" ? col.header : undefined);

export function DataTable<T>({ columns, rows, rowKey, rowHref, rowLabel, rowActions, rowClassName, state, emptyTitle, emptyActions, ariaLabel, className }: DataTableProps<T>): JSX.Element {
  const { t } = useTranslation("common");
  if (state && state.kind !== "ready") return <StateView state={state} inline title={emptyTitle} actions={emptyActions} />;

  const primaryIndex = Math.max(0, columns.findIndex((c) => c.primary));

  return (
    <table className={`dt ${rowHref ? "dt-linked" : ""} ${className ?? ""}`} aria-label={ariaLabel}>
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c.key} scope="col" className={`${alignClass(c.align)} ${c.hideBelow ? `dt-hide-${c.hideBelow}` : ""}`}>
              {c.header}
            </th>
          ))}
          {rowActions && <th scope="col" className="dt-actions-h"><span className="sr-only">{t("accessibility.actions")}</span></th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const href = rowHref?.(row);
          return (
            <tr key={rowKey(row)} className={`${rowHref ? "dt-row-linked" : ""} ${rowClassName?.(row) ?? ""}`}>
              {columns.map((c, i) => {
                const content = c.cell(row);
                const isPrimary = i === primaryIndex;
                return (
                  <td
                    key={c.key}
                    data-label={labelOf(c)}
                    className={`${alignClass(c.align)} ${c.hideBelow ? `dt-hide-${c.hideBelow}` : ""} ${isPrimary ? "dt-primary" : ""}`}
                  >
                    {isPrimary && href ? (
                      <Link to={href} className="dt-rowlink" aria-label={rowLabel?.(row)}>{content}</Link>
                    ) : (
                      content
                    )}
                  </td>
                );
              })}
              {rowActions && <td className="dt-actions">{rowActions(row)}</td>}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
