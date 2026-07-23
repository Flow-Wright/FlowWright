/**
 * The one filter row. Hosts an optional search input, any number of `Select`
 * dropdowns / segmented controls (passed as children), an optional live count,
 * and a Reset affordance. Replaces the per-feature filter anatomies (`.proj-search`,
 * `.audit-search` + `.audit-categories`, `.creds-filter`, `.wrun-filters`).
 *
 * Pair with `useFilterParams` so the hosted state lives in the URL and is shareable.
 */
import { Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";

interface SearchConfig {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
}

interface FilterBarProps {
  /** Search input config; omit for a filter-only bar. */
  search?: SearchConfig;
  /** Filter controls — `Select`s, `SegmentedControl`s, etc. */
  children?: React.ReactNode;
  /** Live result count shown at the end of the bar. */
  count?: React.ReactNode;
  /** Shown as a "Reset" button when a filter is active. */
  onReset?: () => void;
  /** Whether any filter is currently active (controls the Reset button). */
  active?: boolean;
}

export function FilterBar({
  search,
  children,
  count,
  onReset,
  active,
}: FilterBarProps): JSX.Element {
  const { t } = useTranslation("common");
  return (
    <div className="filter-bar">
      {search && (
        <div className="filter-search">
          <Search className="icon" aria-hidden="true" />
          <input
            type="search"
            value={search.value}
            onChange={(e) => search.onChange(e.target.value)}
            placeholder={search.placeholder ?? t("search.label")}
            aria-label={
              search.ariaLabel ?? search.placeholder ?? t("search.label")
            }
          />
        </div>
      )}
      {children && <div className="filter-controls">{children}</div>}
      {count !== undefined && <span className="filter-count">{count}</span>}
      {onReset && active && (
        <button type="button" className="filter-reset" onClick={onReset}>
          <X className="icon-inline" aria-hidden="true" /> {t("actions.reset")}
        </button>
      )}
    </div>
  );
}

export interface Segment {
  value: string;
  label: React.ReactNode;
}

/** Segmented `aria-pressed` control (the Audit category tabs, generalized). */
export function SegmentedControl({
  segments,
  value,
  onChange,
  ariaLabel,
}: {
  segments: Segment[];
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
}): JSX.Element {
  return (
    <div className="segmented" role="group" aria-label={ariaLabel}>
      {segments.map((s) => (
        <button
          key={s.value}
          type="button"
          className="segment"
          aria-pressed={value === s.value}
          onClick={() => onChange(s.value)}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
}
