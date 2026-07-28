/**
 * The one canonical status vocabulary for the whole app. Every status surface —
 * the filled `Pill`, the inline `StatusText`, the `Dot`,
 * and the run/project filters — resolves labels and colours through this map so
 * "SUCCESS/FAILED" vs "pass/fail/run" vs "queue/canc" stop diverging per feature.
 *
 * Policy: `label` is the full title-cased name (badges); `short` is the terse
 * form for dense grid cells and stage timelines; `color` is a semantic token.
 */
import { RUN_STATUSES, type RunStatus } from "@flowwright/api-contract";

export interface StatusMeta {
  /** Full, title-cased label — for pills/badges. */
  label: string;
  /** Terse label — for dense grid cells and the stage timeline. */
  short: string;
  /** Semantic colour token for the status. */
  color: string;
}

// `pending` is a web-only extension of the api-contract lifecycle (stage-level UI state).
const STATUS: Record<RunStatus | "pending", StatusMeta> = {
  success: { label: "Success", short: "success", color: "var(--ok)" },
  failed: { label: "Failed", short: "failed", color: "var(--fail)" },
  running: { label: "Running", short: "running", color: "var(--running)" },
  queued: { label: "Queued", short: "queued", color: "var(--warn)" },
  cancelled: { label: "Cancelled", short: "cancelled", color: "var(--skip)" },
  skipped: { label: "Skipped", short: "skipped", color: "var(--skip)" },
  pending: { label: "Pending", short: "pending", color: "var(--skip)" },
};

/** Resolve a status key to its canonical meta, with a safe fallback for unknowns. */
export function statusMeta(status: string): StatusMeta {
  return STATUS[status as keyof typeof STATUS] ?? { label: status, short: status, color: "var(--dim)" };
}

/** The run statuses offered by every run-status filter, in display order (the
 * api-contract `RUN_STATUSES` set, `running` first for the filter UI). */
// `skipped` is a *stage* status: a run only ever finishes success/failed/cancelled,
// so offering it as a run filter guarantees an empty result.
const RUN_FILTERABLE = RUN_STATUSES.filter((s) => s !== "running" && s !== "skipped");
export const RUN_FILTER_STATUSES = ["running", ...RUN_FILTERABLE] as const satisfies readonly RunStatus[];

/**
 * Canonical `Select` options for a run-status filter. Labels come from the
 * caller's i18n namespace (`statuses.<key>`); colours from `statusMeta`.
 */
type RunFilterStatusKey = `statuses.${(typeof RUN_FILTER_STATUSES)[number]}`;

export function runStatusFilterOptions(t: (key: RunFilterStatusKey) => string): { value: string; label: string; dot: string; color: string }[] {
  return RUN_FILTER_STATUSES.map((s) => {
    const { color } = statusMeta(s);
    return { value: s, label: t(`statuses.${s}`), dot: color, color };
  });
}
