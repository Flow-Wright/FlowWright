import { formatBytes, formatDateTime, formatDateTimeWithZone, formatDuration, formatRelativeTime } from "../../i18n/format";
export const fmtDur = formatDuration;

export function fmtTime(ms: number): string {
  return formatDateTime(ms);
}

/** Absolute time with the display zone's abbreviation, for headers where the
 * zone matters (log timestamps are rendered in the same zone). */
export function fmtTimeZ(ms: number): string {
  return formatDateTimeWithZone(ms);
}

/** Middle-truncate a long path-like string, keeping the discriminating tail. */
export function midTrunc(s: string, max = 48): string {
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) / 2);
  return `${s.slice(0, head)}…${s.slice(s.length - (max - 1 - head))}`;
}

/** Truncate a long id to its discriminating suffix ("…3f9a2c1d"). */
export function tailTrunc(id: string, keep = 10): string {
  return id.length <= keep + 1 ? id : `…${id.slice(-keep)}`;
}

/** Compact relative time ("2s ago", "4m ago") for live freshness like worker heartbeats. */
export function fmtAgo(ms: number): string {
  return formatRelativeTime(ms);
}

/** The human name for a run: its per-project sequential `#N`, falling back to
 * the raw id for project-less runs that predate numbering. */
export function runIdLabel(run: { runNumber?: number | null; id: string }): string {
  return run.runNumber != null ? `#${run.runNumber}` : run.id;
}

export function isTerminal(status: string): boolean {
  return status !== "queued" && status !== "running";
}

export const fmtBytes = formatBytes;

/** "retry:admin" | "github:octocat" -> "admin" | "octocat"; bare strings pass through. */
export function fmtTrigger(t: string): string {
  const i = t.indexOf(":");
  return i >= 0 ? t.slice(i + 1) : t;
}

/** Keep a live log buffer bounded: when `text` exceeds `max` chars, drop the
 * oldest, cutting on a line boundary, and mark the trim so the view stays
 * responsive on a long, noisy run. */
export function capTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const sliced = text.slice(text.length - max);
  const nl = sliced.indexOf("\n");
  const aligned = nl >= 0 && nl < sliced.length - 1 ? sliced.slice(nl + 1) : sliced;
  return `…(earlier output trimmed)…\n${aligned}`;
}

/** A simple interval hook that also fires immediately. */
import { useEffect } from "react";
export function usePoll(fn: () => void, ms: number, deps: unknown[] = []): void {
  useEffect(() => {
    fn();
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
