/**
 * `hashFiles` — hash the contents of files matching one or more glob patterns,
 * for building cache keys (`node-${await hashFiles('pnpm-lock.yaml')}`).
 *
 * It runs during the recording dry-run (which has real filesystem access), so
 * the resulting key is baked concretely into the IR. Same inputs → same digest.
 */
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const MAGIC = /[*?[\]]/;
const SKIP_DIRS = new Set(["node_modules", ".git", ".flowwright", "dist", "coverage", ".next", ".turbo"]);

export interface HashFilesOptions {
  readonly cwd?: string;
}

/** Returns a 16-char hex digest over the matched files' relative paths + contents. */
export async function hashFiles(patterns: string | string[], options: HashFilesOptions = {}): Promise<string> {
  const cwd = options.cwd ?? process.cwd();
  const pats = Array.isArray(patterns) ? patterns : [patterns];

  const matched = new Set<string>();
  for (const pattern of pats) {
    for (const rel of await expand(pattern, cwd)) matched.add(rel);
  }

  const files = [...matched].sort();
  const hash = createHash("sha256");
  for (const rel of files) {
    hash.update(rel);
    hash.update("\0");
    try {
      hash.update(await readFile(join(cwd, rel)));
    } catch {
      /* unreadable: hash the path only */
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

async function expand(pattern: string, cwd: string): Promise<string[]> {
  const normalized = pattern.split(sep).join("/");
  if (!MAGIC.test(normalized)) {
    try {
      await stat(join(cwd, normalized));
      return [normalized];
    } catch {
      return [];
    }
  }
  const re = globToRegExp(normalized);
  const out: string[] = [];
  await walk(cwd, cwd, out, re);
  return out;
}

async function walk(dir: string, root: string, out: string[], re: RegExp): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(join(dir, entry.name), root, out, re);
    } else if (entry.isFile()) {
      const rel = relative(root, join(dir, entry.name)).split(sep).join("/");
      if (re.test(rel)) out.push(rel);
    }
  }
}

function globToRegExp(glob: string): RegExp {
  const special = new Set([".", "+", "^", "$", "{", "}", "(", ")", "|", "\\"]);
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (special.has(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`^${re}$`);
}
