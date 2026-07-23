/**
 * Provider-neutral trigger policy evaluation.
 *
 * A pure function: given a normalized {@link SourceControlEvent} and a project's
 * trigger policy, decide whether the event should start a run. Filters are
 * evaluated *after* authentication and normalization. The default (no policy /
 * no matching section) is **no** provider-triggered execution.
 *
 * Globs are a small, documented, bounded subset: `*` matches any run of
 * characters except `/`, `**` matches across `/`, and `?` matches a single
 * character. Patterns are validated at the API boundary (`TriggerPolicyRequest`)
 * so nothing regex/shell-unsafe reaches here.
 */
import type { SourceControlEvent } from "./provider-adapter.js";

export interface TriggerPolicy {
  push?: { branches: string[] };
  pullRequest?: { actions: string[] };
  tag?: { patterns: string[] };
}

export type TriggerDecision = { accepted: true } | { accepted: false; reason: string };

/** Strip a leading `refs/heads/` or `refs/tags/` so patterns match short names. */
function shortRef(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

/** Compile a bounded glob to an anchored RegExp. Only `*`, `**`, and `?` are
 * special; every other character is matched literally. */
function globToRegExp(glob: string): RegExp {
  const chars = [...glob];
  let out = "^";
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === "*") {
      if (chars[i + 1] === "*") {
        out += ".*";
        i++;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(out + "$");
}

/** Does `value` match at least one of the bounded globs? */
export function matchesAny(value: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => globToRegExp(p).test(value));
}

/**
 * Decide whether an event passes the project's trigger policy. Returns an
 * accept, or a skip with a non-sensitive reason for diagnostics.
 */
export function evaluateTriggerPolicy(event: SourceControlEvent, policy: TriggerPolicy | null | undefined): TriggerDecision {
  if (policy === null || policy === undefined) return { accepted: false, reason: "no trigger policy configured" };

  switch (event.type) {
    case "push": {
      const branches = policy.push?.branches;
      if (branches === undefined || branches.length === 0) return { accepted: false, reason: "push triggers not enabled" };
      const branch = shortRef(event.headRef ?? event.ref);
      return matchesAny(branch, branches) ? { accepted: true } : { accepted: false, reason: `branch "${branch}" did not match push filters` };
    }
    case "pull_request": {
      const actions = policy.pullRequest?.actions;
      if (actions === undefined || actions.length === 0) return { accepted: false, reason: "pull-request triggers not enabled" };
      const action = event.action ?? "";
      return actions.includes(action) ? { accepted: true } : { accepted: false, reason: `pull-request action "${action}" not enabled` };
    }
    case "tag": {
      const patterns = policy.tag?.patterns;
      if (patterns === undefined || patterns.length === 0) return { accepted: false, reason: "tag triggers not enabled" };
      const tag = shortRef(event.ref);
      return matchesAny(tag, patterns) ? { accepted: true } : { accepted: false, reason: `tag "${tag}" did not match tag filters` };
    }
    case "manual":
      // Manual dispatch is authorized elsewhere (not a policy-filtered event).
      return { accepted: true };
    default:
      return { accepted: false, reason: `unsupported event type` };
  }
}

/** Narrow an arbitrary stored value (the link's parsed `triggers_json`) into a
 * {@link TriggerPolicy}, tolerating garbage as "no policy". */
export function asTriggerPolicy(value: unknown): TriggerPolicy | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const policy: TriggerPolicy = {};
  const push = v.push as { branches?: unknown } | undefined;
  if (push && Array.isArray(push.branches)) policy.push = { branches: push.branches.map(String) };
  const pr = v.pullRequest as { actions?: unknown } | undefined;
  if (pr && Array.isArray(pr.actions)) policy.pullRequest = { actions: pr.actions.map(String) };
  const tag = v.tag as { patterns?: unknown } | undefined;
  if (tag && Array.isArray(tag.patterns)) policy.tag = { patterns: tag.patterns.map(String) };
  return policy;
}
