/**
 * Fork / untrusted-event trust policy.
 *
 * A pull/merge request from an external fork can attempt to print, upload, or
 * misuse any credential exposed to it. The conservative policy rejects
 * **fork-originated events outright** — no
 * run is created, so no workspace/project/environment/provider credential is
 * ever exposed to unreviewed fork code. Until isolated, credential-free execution
 * is enforceable, fork PRs do not run.
 *
 * A webhook sender's provider role is never, on its own, authorization to use
 * FlowWright credentials — trust is decided here from the normalized event, not
 * from the sender.
 */
import type { SourceControlEvent } from "./provider-adapter.js";

export type TrustDecision = { trusted: true } | { trusted: false; reason: string };

/** Decide whether a normalized event may start a credentialed run. Every
 * fork-originated event is untrusted and rejected. */
export function isTrustedEvent(event: SourceControlEvent): TrustDecision {
  if (event.fork) {
    return { trusted: false, reason: "fork-originated event rejected (credential-free fork execution not yet enforceable)" };
  }
  return { trusted: true };
}
