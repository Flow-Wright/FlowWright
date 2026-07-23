/**
 * Content-addressed cache store under `.flowwright/cache/`.
 *
 * Each entry is keyed by a hash of its cache key (so arbitrary key strings are
 * filesystem-safe) and holds a copy of the cached path plus metadata. Saves are
 * atomic (write to a tmp dir, then rename) and content-addressed (an existing
 * key is never re-saved).
 *
 * Uses a recursive copy; a future optimization can swap in hardlink/reflink-based
 * materialization without changing the cache interface.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface CacheStore {
  /** Restore a cached entry into `destPath`. Resolves to `true` on a hit. */
  restore(key: string, destPath: string): Promise<boolean>;
  /** Save `srcPath` under `key`. No-op if the path is missing or already cached. */
  save(key: string, srcPath: string): Promise<void>;
}

/** Entry count + total bytes of a {@link FileCacheStore} root, for storage
 * visibility. Best-effort: returns zeros if the root is absent. */
export function cacheUsage(root: string): { entries: number; bytes: number } {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return { entries: 0, bytes: 0 };
  }
  let entries = 0;
  let bytes = 0;
  for (const name of names) {
    if (name.includes(".tmp-")) continue; // in-flight save
    const size = pathSize(join(root, name, "data"));
    if (size === null) continue;
    entries++;
    bytes += size;
  }
  return { entries, bytes };
}

function pathSize(path: string): number | null {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  for (const entry of readdirSync(path)) {
    const s = pathSize(join(path, entry));
    if (s !== null) total += s;
  }
  return total;
}

export class FileCacheStore implements CacheStore {
  constructor(private readonly root: string) {}

  private entryDir(key: string): string {
    return join(this.root, createHash("sha256").update(key).digest("hex").slice(0, 32));
  }

  async restore(key: string, destPath: string): Promise<boolean> {
    const dir = this.entryDir(key);
    const data = join(dir, "data");
    if (!existsSync(join(dir, "meta.json")) || !existsSync(data)) return false;
    await mkdir(dirname(destPath), { recursive: true });
    await rm(destPath, { recursive: true, force: true });
    await cp(data, destPath, { recursive: true });
    return true;
  }

  async save(key: string, srcPath: string): Promise<void> {
    if (!existsSync(srcPath)) return; // nothing to cache
    const dir = this.entryDir(key);
    if (existsSync(dir)) return; // content-addressed: already saved

    const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp, { recursive: true });
    await cp(srcPath, join(tmp, "data"), { recursive: true });
    await writeFile(join(tmp, "meta.json"), JSON.stringify({ key, path: srcPath, savedAt: new Date().toISOString() }));
    await mkdir(this.root, { recursive: true });
    try {
      await rename(tmp, dir);
    } catch {
      // Lost a race with a concurrent save (entry now exists) — discard our tmp.
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
