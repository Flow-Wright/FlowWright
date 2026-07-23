/** Best-effort git context for evaluating declarative `when` (branch/tag). */
import { execFileSync } from "node:child_process";
import type { GitInfo } from "@flowwright/runtime";

function git(cwd: string, args: string[]): string | undefined {
  try {
    const out = execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

export function detectGit(cwd: string): GitInfo {
  const info: { branch?: string; sha?: string; tag?: string } = {};
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== undefined && branch !== "HEAD") info.branch = branch;
  const sha = git(cwd, ["rev-parse", "HEAD"]);
  if (sha !== undefined) info.sha = sha;
  const tag = git(cwd, ["tag", "--points-at", "HEAD"])?.split("\n")[0];
  if (tag !== undefined && tag.length > 0) info.tag = tag;
  return info;
}
