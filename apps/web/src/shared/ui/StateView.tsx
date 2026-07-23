/**
 * Distinguish the states a data view can be in: loading vs not-found vs
 * unauthorized/forbidden vs a generic error vs empty data, instead of collapsing
 * them into one "Loading..." string.
 */
import { ApiRequestError } from "../lib/api";
import { BeaverBadge, type BeaverTone } from "./BeaverBadge";
import { BeaverLoader } from "./BeaverLoader";
import { EmptyState } from "./EmptyState";
import { i18n } from "../../i18n";

export type StateKind = "loading" | "notfound" | "unauthorized" | "forbidden" | "error" | "empty" | "nomatch" | "ready";

export interface ViewState {
  kind: StateKind;
  message: string;
}

export interface StateMessages {
  loading?: string;
  notFound?: string;
  unauthorized?: string;
  forbidden?: string;
  error?: string;
  empty?: string;
  /** Shown when data exists but the active filters/search hide it all. */
  noMatch?: string;
}

/**
 * Resolve a query into a renderable state. `ready` means render the real data.
 *
 * `isFiltered` splits the empty case in two: a truly-empty dataset ("Nothing here
 * yet.") vs. a non-empty dataset the current filters hide ("Nothing matches…").
 * This retires the per-feature bespoke filtered-empty divs (`.proj-empty`,
 * `.audit-no-match`, `.cred-empty`, `.pd-empty`).
 */
export function resolveState(input: { isLoading: boolean; error: unknown; isEmpty?: boolean; isFiltered?: boolean; messages: StateMessages }): ViewState {
  const m = input.messages;
  if (input.isLoading) return { kind: "loading", message: m.loading ?? i18n.t("status.loading") };

  const e = input.error;
  if (e) {
    if (e instanceof ApiRequestError) {
      if (e.status === 404 && m.notFound !== undefined) return { kind: "notfound", message: m.notFound };
      // 401 is handled globally (the app redirects a signed-out session to /login);
      // 403 means the caller is signed in but lacks the role — no token/sign-in
      // affordance helps, so we just state the restriction.
      if (e.status === 401) return { kind: "unauthorized", message: m.unauthorized ?? i18n.t("status.unauthorized") };
      if (e.status === 403) return { kind: "forbidden", message: m.forbidden ?? i18n.t("status.forbidden") };
    }
    return { kind: "error", message: m.error ?? i18n.t("status.requestFailed") };
  }

  if (input.isEmpty === true) {
    if (input.isFiltered === true) return { kind: "nomatch", message: m.noMatch ?? i18n.t("status.noMatch") };
    return { kind: "empty", message: m.empty ?? i18n.t("status.empty") };
  }
  return { kind: "ready", message: "" };
}

/** The beaver's tone per state — loading keeps the neutral spinner (the beaver is
 * a "moment", not a busy indicator). */
const STATE_TONE: Partial<Record<StateKind, BeaverTone>> = {
  empty: "neutral",
  nomatch: "neutral",
  notfound: "neutral",
  unauthorized: "info",
  forbidden: "warning",
  error: "danger",
};

/** Render a non-ready state as the beaver mascot (or a spinner while loading) +
 * message. A true-empty moment (`empty`/`notfound`) with a `title` renders the
 * richer {@link EmptyState} — heading + description + optional CTA(s); everything
 * else keeps the compact badge + message. */
export function StateView({ state, inline, title, actions }: { state: ViewState; inline?: boolean; title?: string | undefined; actions?: React.ReactNode }): JSX.Element {
  if (state.kind === "loading") return <BeaverLoader variant={inline ? "inline" : "panel"} message={state.message} />;

  const tone = STATE_TONE[state.kind];
  const rich = title !== undefined && (state.kind === "empty" || state.kind === "notfound");
  if (rich) {
    // A titled empty is a page-level moment → the full hero, regardless of the
    // `inline` flag (which only sizes the compact fallback below).
    return <EmptyState tone={tone ?? "neutral"} size="page" title={title} description={state.message} actions={actions} />;
  }
  return (
    <div className={`state-block ${inline ? "inline" : ""} state-${state.kind}`} role={state.kind === "error" || state.kind === "forbidden" ? "alert" : undefined}>
      <BeaverBadge tone={tone ?? "neutral"} size={inline ? "inline" : "empty"} />
      <p>{state.message}</p>
    </div>
  );
}
