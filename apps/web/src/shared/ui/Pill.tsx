/**
 * Status display family. All variants resolve their label/colour through
 * the single `statusMeta` vocabulary (see ./status) so the app shows one
 * consistent set of status names and hues:
 *   - `Pill`       — filled badge (delivery format, e.g. notification channels)
 *   - `StatusText` — inline "● pass" coloured text; the canonical run/stage status renderer
 *   - `Dot`        — bare status dot (project/sidebar identity)
 *
 * Each gives a small spring "pop" when its status *changes* (e.g. a live run going
 * queued → running → success) — never on first mount, so tables don't shimmer on
 * load. Disabled under prefers-reduced-motion.
 */
import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "../lib/use-reduced-motion";
import { statusMeta } from "./status";

/** One-shot pop when `value` changes (not on first mount); null under reduced motion. */
function usePop(value: string): number | null {
  const reduce = useReducedMotion();
  const prev = useRef(value);
  const first = useRef(true);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (prev.current !== value) {
      prev.current = value;
      if (!first.current) setN((x) => x + 1);
    }
    first.current = false;
  }, [value]);
  if (reduce) return null;
  return n;
}

export function Pill({ status }: { status: string }): JSX.Element {
  const pop = usePop(status);
  const label = statusMeta(status).label;
  const cls = `pill s-${status}`;
  if (!pop) return <span className={cls}>{label}</span>;
  return <span key={pop} className={`${cls} status-pop`}>{label}</span>;
}

/** Inline status as the Signal "● pass" coloured text used in the grid tables
 * (distinct from the filled `Pill` badge). */
export function StatusText({ status }: { status: string }): JSX.Element {
  const meta = statusMeta(status);
  const pop = usePop(status);
  const cls = "status-text";
  const dotCls = `st-dot${status === "running" ? " st-dot--running" : ""}`;
  const body = (
    <>
      <i className={dotCls} aria-hidden="true" />
      {meta.short}
    </>
  );
  if (!pop) return <span className={cls} style={{ color: meta.color }}>{body}</span>;
  return <span key={pop} className={`${cls} status-pop`} style={{ color: meta.color }}>{body}</span>;
}

export function Dot({ status }: { status: string }): JSX.Element {
  // Status is conveyed by text wherever a Dot appears, but label it so the
  // signal never depends on colour alone (a11y).
  const pop = usePop(status);
  const label = status === "" ? "no runs yet" : `status: ${status}`;
  const cls = `dot ${status}`;
  if (!pop) return <span className={cls} role="img" aria-label={label} />;
  return <span key={pop} className={`${cls} status-pop`} role="img" aria-label={label} />;
}
