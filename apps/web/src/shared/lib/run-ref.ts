import type { RunSummaryDto } from "@flowwright/api-contract";

export interface RunRef {
  /** Display label: `pr/N` / `mr/N` for a PR, else the git branch (or "—"). */
  label: string;
  kind: "branch" | "pull_request" | "none";
  /** Set for a branch ref — the runs filter param to jump to it. */
  branch?: string;
  /** Set for a PR ref — the runs filter param to jump to it. */
  changeNumber?: number;
}

/** The ref a run targeted: a pull/merge request (`pr/N`/`mr/N`) when it has a source change
 * number, otherwise its git branch. Matches the backend `listProjectRefs` grouping. */
export function runRef(run: Pick<RunSummaryDto, "gitBranch" | "source">): RunRef {
  const change = run.source?.changeNumber ?? null;
  if (change !== null) {
    const prefix = run.source?.provider === "gitlab" ? "mr/" : "pr/";
    return { label: `${prefix}${change}`, kind: "pull_request", changeNumber: change };
  }
  if (run.gitBranch) return { label: run.gitBranch, kind: "branch", branch: run.gitBranch };
  return { label: "—", kind: "none" };
}
