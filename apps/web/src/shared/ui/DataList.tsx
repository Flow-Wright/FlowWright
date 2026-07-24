/**
 * The card/feed sibling of `DataTable`, for genuinely non-tabular collections —
 * the Credentials cards, the Activity feed — so they stop faking a table with CSS
 * grid. Renders a semantic `<ul>` of items and handles the non-ready state.
 *
 * Items keep their own internal layout via `renderItem`. When a whole card should
 * navigate, put a `<Link className="dl-itemlink">` on the title inside `renderItem`
 * — the CSS stretches it over the card (accessible whole-card click without an
 * empty wrapper link). Cards that open a modal or are static need no link.
 */
import { StateView, type ViewState } from "./StateView";

interface DataListProps<T> {
  items: T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => React.ReactNode;
  /** Non-ready state; when set and not `ready`, renders `StateView` instead of the list. */
  state?: ViewState | undefined;
  /** Heading for the empty/not-found "beaver moment" (upgrades it to the rich EmptyState). */
  emptyTitle?: string;
  /** CTA button(s) shown in the empty/not-found state. */
  emptyActions?: React.ReactNode;
  ariaLabel?: string;
  className?: string;
}

export function DataList<T>({ items, itemKey, renderItem, state, emptyTitle, emptyActions, ariaLabel, className }: DataListProps<T>): JSX.Element {
  if (state && state.kind !== "ready") return <StateView state={state} inline title={emptyTitle} actions={emptyActions} />;

  return (
    <ul className={`dl ${className ?? ""}`} aria-label={ariaLabel}>
      {items.map((item) => (
        <li key={itemKey(item)} className="dl-item">{renderItem(item)}</li>
      ))}
    </ul>
  );
}
