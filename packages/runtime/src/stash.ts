/**
 * Run-scoped, ephemeral file stash — the backing store for `stash`/`unstash`.
 *
 * Unlike the cache (permanent, content-addressed, single path) or artifacts
 * (upload-only, retained), a stash is a named set of files copied out of the
 * workspace to pass to a later stage, then deleted when the run ends. The local
 * implementation is a filesystem copy; a remote/parallel executor would need an
 * object-backed store (mirroring the S3 cache).
 *
 * Local FS, single-host: concurrent runs get isolated roots (a per-run token from
 * run.ts), so same-workspace runs don't clobber each other's stashes.
 */
import { cp, copyFile, glob, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

export interface StashStore {
  /** Copy the matched files out of `cwd` under `name`. */
  save(name: string, cwd: string, includes?: readonly string[], excludes?: readonly string[]): Promise<void>;
  /** Restore a previously saved stash into `cwd`. Returns false if `name` was never stashed. */
  restore(name: string, cwd: string): Promise<boolean>;
  /** Delete every stash for this run. */
  clear(): Promise<void>;
}

/** Is `child` inside `root` (or equal to it)? Guards against `..` in globs. */
function within(root: string, child: string): boolean {
  return child === root || child.startsWith(root + sep);
}

export class FileStashStore implements StashStore {
  constructor(private readonly root: string) {}

  private dir(name: string): string {
    return join(this.root, encodeURIComponent(name));
  }

  async save(name: string, cwd: string, includes?: readonly string[], excludes?: readonly string[]): Promise<void> {
    const base = resolve(cwd);
    const dest = this.dir(name);
    await rm(dest, { recursive: true, force: true }); // overwrite any prior stash of this name
    const patterns = includes && includes.length > 0 ? [...includes] : ["**/*"];

    const excluded = new Set<string>();
    for (const ex of excludes ?? []) {
      for await (const rel of glob(ex, { cwd: base })) excluded.add(rel);
    }

    for await (const rel of glob(patterns, { cwd: base })) {
      if (excluded.has(rel)) continue;
      const src = resolve(base, rel);
      if (!within(base, src)) continue; // a `..` glob must not escape the workspace
      const st = await stat(src).catch(() => null);
      if (st === null || !st.isFile()) continue;
      const dst = join(dest, rel);
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(src, dst);
    }
  }

  async restore(name: string, cwd: string): Promise<boolean> {
    const dest = this.dir(name);
    const st = await stat(dest).catch(() => null);
    if (st === null || !st.isDirectory()) return false;
    await cp(dest, resolve(cwd), { recursive: true });
    return true;
  }

  async clear(): Promise<void> {
    await rm(this.root, { recursive: true, force: true }).catch(() => {});
  }
}
