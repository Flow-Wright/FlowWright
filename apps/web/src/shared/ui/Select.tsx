/**
 * Reusable Signal dropdown configured per use — single or multi, optional typeahead,
 * status dots and per-option colours, with loading/empty states. Replaces native
 * <select> across the app (audit filters, role pickers, log level, …).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";

export interface SelectOption {
  value: string;
  /** Display text (defaults to `value`). */
  label?: string;
  /** Optional leading status dot colour. */
  dot?: string;
  /** Optional label colour (e.g. severity for audit actions). */
  color?: string;
}

interface CommonProps {
  options: SelectOption[];
  placeholder?: string;
  /** Prefix shown in the trigger, e.g. `actor` → "actor: alex". */
  label?: string;
  searchable?: boolean;
  mono?: boolean;
  ariaLabel?: string;
  disabled?: boolean;
  loading?: boolean;
  /** Optional leading icon in the trigger (e.g. a globe for a compact language picker). */
  icon?: ReactNode;
  /** Overrides the trigger's displayed value text; the menu still shows full labels. */
  compactValue?: string;
}

type Props = CommonProps &
  (
    | { multi?: false; value: string | null; onChange: (value: string) => void }
    | { multi: true; value: string[]; onChange: (value: string[]) => void }
  );

type MenuPlacement = "top" | "bottom";

interface MenuPosition {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: MenuPlacement;
}

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 6;
const MIN_MENU_WIDTH = 200;

export function Select(props: Props): JSX.Element {
  const { t } = useTranslation("common");
  const { options, placeholder, label, searchable, mono, ariaLabel, disabled, loading, icon, compactValue } = props;
  const multi = props.multi === true;
  const selected: string[] = multi ? props.value : props.value != null && props.value !== "" ? [props.value] : [];

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const positionMenu = useCallback((): void => {
    const root = rootRef.current;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!root || !trigger || !menu) return;

    const viewport = window.visualViewport;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportWidth = viewport?.width ?? window.innerWidth;
    const viewportHeight = viewport?.height ?? window.innerHeight;
    const viewportRight = viewportLeft + viewportWidth;
    const viewportBottom = viewportTop + viewportHeight;
    const triggerRect = trigger.getBoundingClientRect();
    const maxWidth = Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2);
    const width = Math.min(Math.max(triggerRect.width, MIN_MENU_WIDTH), maxWidth);

    // Remove the previous constraint before measuring the menu's natural height.
    menu.style.width = `${width}px`;
    menu.style.maxHeight = "none";
    const naturalHeight = menu.scrollHeight || menu.getBoundingClientRect().height;
    const spaceBelow = Math.max(0, viewportBottom - VIEWPORT_MARGIN - triggerRect.bottom - MENU_GAP);
    const spaceAbove = Math.max(0, triggerRect.top - viewportTop - VIEWPORT_MARGIN - MENU_GAP);
    const placement: MenuPlacement = naturalHeight <= spaceBelow || spaceBelow >= spaceAbove ? "bottom" : "top";
    const availableHeight = placement === "bottom" ? spaceBelow : spaceAbove;
    const renderedHeight = Math.min(naturalHeight, availableHeight);
    const direction = root.closest<HTMLElement>("[dir]")?.dir || getComputedStyle(root).direction;
    const preferredLeft = direction === "rtl" ? triggerRect.right - width : triggerRect.left;
    const minLeft = viewportLeft + VIEWPORT_MARGIN;
    const maxLeft = viewportRight - VIEWPORT_MARGIN - width;
    const left = Math.min(Math.max(preferredLeft, minLeft), Math.max(minLeft, maxLeft));
    const top = placement === "bottom"
      ? triggerRect.bottom + MENU_GAP
      : triggerRect.top - MENU_GAP - renderedHeight;
    const next = { top, left, width, maxHeight: availableHeight, placement };

    // ResizeObserver may call this again without producing a React state change.
    // Restore the constraint synchronously so the measurement style never leaks.
    menu.style.maxHeight = `${availableHeight}px`;

    setMenuPosition((current) =>
      current &&
      current.top === next.top &&
      current.left === next.left &&
      current.width === next.width &&
      current.maxHeight === next.maxHeight &&
      current.placement === next.placement
        ? current
        : next,
    );
  }, []);

  const filtered = useMemo(() => {
    if (!searchable || query === "") return options;
    const q = query.toLowerCase();
    return options.filter((o) => (o.label ?? o.value).toLowerCase().includes(q));
  }, [options, searchable, query]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const onDoc = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    if (searchable) inputRef.current?.focus();
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, searchable]);

  useLayoutEffect(() => {
    if (!open) return;
    positionMenu();
  }, [filtered, loading, multi, open, positionMenu, searchable]);

  useEffect(() => {
    if (!open) return;

    const onViewportChange = (): void => positionMenu();
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    window.visualViewport?.addEventListener("resize", onViewportChange);
    window.visualViewport?.addEventListener("scroll", onViewportChange);

    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(onViewportChange);
    if (triggerRef.current) observer?.observe(triggerRef.current);
    if (menuRef.current) observer?.observe(menuRef.current);

    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
      window.visualViewport?.removeEventListener("resize", onViewportChange);
      window.visualViewport?.removeEventListener("scroll", onViewportChange);
      observer?.disconnect();
    };
  }, [open, positionMenu]);

  const labelOf = (v: string): string => options.find((o) => o.value === v)?.label ?? v;

  const toggleOpen = (): void => {
    if (disabled) return;
    if (!open) setMenuPosition(null);
    setOpen((value) => !value);
  };
  const choose = (v: string): void => {
    if (props.multi === true) {
      const next = selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v];
      props.onChange(next);
    } else {
      props.onChange(v);
      setOpen(false);
    }
  };
  const removeChip = (v: string, e: React.MouseEvent | React.KeyboardEvent): void => {
    e.stopPropagation();
    if (props.multi === true) props.onChange(selected.filter((x) => x !== v));
  };

  // Keyboard support for a nested clickable (chip remove, clear, apply): fire on
  // Enter/Space so it's operable without a mouse. Native <button> isn't used here
  // to preserve the existing inline chip/footer styling.
  const pressable = (fn: () => void) => ({
    role: "button" as const,
    tabIndex: 0,
    onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); fn(); } },
  });

  // Roving keyboard navigation over the listbox options (WCAG 2.1.1).
  const onListKeyDown = (e: React.KeyboardEvent): void => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleOpen(); }
      return;
    }
    if (e.key === "ArrowDown") { e.preventDefault(); setActiveIndex((i) => Math.min(i + 1, filtered.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActiveIndex((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Home") { e.preventDefault(); setActiveIndex(0); }
    else if (e.key === "End") { e.preventDefault(); setActiveIndex(filtered.length - 1); }
    else if (e.key === "Enter") { e.preventDefault(); const o = filtered[activeIndex]; if (o) choose(o.value); }
  };

  // Keep the active option in range + scrolled into view as the list filters.
  useEffect(() => { setActiveIndex((i) => Math.min(Math.max(i, 0), Math.max(filtered.length - 1, 0))); }, [filtered.length]);
  useEffect(() => { if (open) setActiveIndex(0); }, [open]);
  useLayoutEffect(() => {
    if (open) menuRef.current?.querySelector(".sel-opt.active")?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  const activeOptionId = open && filtered[activeIndex] ? `sel-opt-${activeIndex}` : undefined;
  const empty = !loading && filtered.length === 0;

  return (
    <div className="sel" ref={rootRef}>
      <div
        ref={triggerRef}
        className={`sel-trigger ${open ? "open" : ""} ${disabled ? "disabled" : ""}`}
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        aria-activedescendant={searchable ? undefined : activeOptionId}
        tabIndex={disabled ? -1 : 0}
        onClick={toggleOpen}
        onKeyDown={onListKeyDown}
      >
        {icon && <span className="sel-icon" aria-hidden="true">{icon}</span>}
        {label && <span className="sel-prefix">{label}:</span>}
        {compactValue !== undefined ? (
          <span className={`sel-value ${mono ? "mono" : ""}`}>{compactValue}</span>
        ) : (
          <>
            {selected.length === 0 && <span className="sel-placeholder">{placeholder}</span>}
            {!multi && selected.length > 0 && <span className={`sel-value ${mono ? "mono" : ""}`}>{labelOf(selected[0]!)}</span>}
          </>
        )}
        {multi && selected.length > 0 && (
          <span className="sel-chips">
            {selected.map((v) => (
              <span className="sel-chip" key={v}>
                {labelOf(v)}
                <span className="sel-chip-x" aria-label={t("accessibility.removeOption", { label: labelOf(v) })} onClick={(e) => removeChip(v, e)} {...pressable(() => props.multi === true && props.onChange(selected.filter((x) => x !== v)))}><X className="icon-inline" aria-hidden="true" /></span>
              </span>
            ))}
          </span>
        )}
        <span className="sel-caret" aria-hidden="true"><ChevronDown className="icon-inline" /></span>
      </div>

      {open && (
        <div
          ref={menuRef}
          className="sel-menu"
          role="listbox"
          data-placement={menuPosition?.placement}
          style={menuPosition === null
            ? { position: "fixed", visibility: "hidden" }
            : {
                position: "fixed",
                top: menuPosition.top,
                left: menuPosition.left,
                width: menuPosition.width,
                maxHeight: menuPosition.maxHeight,
              }}
        >
          {searchable && (
            <div className="sel-search">
              <Search className="icon" aria-hidden="true" />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onListKeyDown}
                placeholder={t("select.search", { label: label ?? t("select.options") })}
                aria-label={t("accessibility.filterOptions")}
                aria-activedescendant={activeOptionId}
                aria-controls="sel-listbox"
              />
              {query !== "" && <span className="sel-search-x" aria-label={t("accessibility.clearFilter")} onClick={() => setQuery("")} {...pressable(() => setQuery(""))}><X className="icon-inline" aria-hidden="true" /></span>}
            </div>
          )}
          {loading ? (
            <div className="sel-loading">
              {[0, 1, 2, 3].map((i) => <div key={i} className="sel-skel" style={{ animationDelay: `${i * 0.18}s`, width: i === 3 ? "70%" : "100%" }} />)}
            </div>
          ) : empty ? (
            <div className="sel-empty"><div className="sel-empty-glyph" aria-hidden="true"><Search className="icon" /></div>{query !== "" ? t("select.noMatchesFor", { query }) : t("select.noMatches")}</div>
          ) : (
            <div className="sel-list" id="sel-listbox">
              {filtered.map((o, idx) => {
                const isSel = selected.includes(o.value);
                return (
                  <div key={o.value} id={`sel-opt-${idx}`} className={`sel-opt ${idx === activeIndex ? "active" : ""}`} role="option" aria-selected={isSel} onMouseEnter={() => setActiveIndex(idx)} onClick={() => choose(o.value)}>
                    {multi && <span className={`sel-box ${isSel ? "on" : ""}`} aria-hidden="true">{isSel ? <Check className="icon-inline" /> : ""}</span>}
                    {o.dot && <span className="sel-dot" style={{ background: o.dot }} aria-hidden="true" />}
                    <span className={`sel-opt-label ${mono ? "mono" : ""}`} style={{ color: isSel ? "var(--sg-bright)" : o.color ?? "var(--text)" }}>{o.label ?? o.value}</span>
                    {!multi && isSel && <span className="sel-check" aria-hidden="true"><Check className="icon-inline" /></span>}
                  </div>
                );
              })}
            </div>
          )}
          {multi && !loading && !empty && (
            <div className="sel-foot">
              <span>{t("select.selected", { count: selected.length })}</span>
              <span className="sel-clear" onClick={() => props.multi === true && props.onChange([])} {...pressable(() => props.multi === true && props.onChange([]))}>{t("actions.clear")}</span>
              <span className="sel-apply" onClick={() => setOpen(false)} {...pressable(() => setOpen(false))}>{t("actions.apply")}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
