/**
 * `artifact` and `cache` primitives. Like {@link sh}, they record intent during
 * the recording pass rather than touching the filesystem: `artifact.upload`
 * contributes to a stage's `produces`, and `cache.restore`/`cache.save` add
 * entries to its `cacheKeys`.
 */
import { requireRecorder } from "./recorder.js";

export interface CacheKeyOptions {
  /** Cache key, e.g. `node-${hashFiles('pnpm-lock.yaml')}`. */
  readonly key: string;
}

export const artifact = {
  /** Declare an output path produced by this stage. */
  upload(path: string): Promise<void> {
    requireRecorder("artifact.upload").produces.push(path);
    return Promise.resolve();
  },
};

export const cache = {
  /**
   * Restore a cached path by key. Records a `restore` cacheKey.
   *
   * Returns nothing: this runs during the recording pass, before any cache is
   * consulted, so there is no hit/miss to report. The real restore happens later
   * — possibly on another machine — and surfaces as a `cache.restored` event.
   * Make the command idempotent rather than branching on a result here.
   */
  restore(path: string, opts: CacheKeyOptions): Promise<void> {
    requireRecorder("cache.restore").cacheKeys.push({ op: "restore", path, key: opts.key, resolvedKey: null });
    return Promise.resolve();
  },
  /** Save a path under a key. Records a `save` cacheKey. */
  save(path: string, opts: CacheKeyOptions): Promise<void> {
    requireRecorder("cache.save").cacheKeys.push({ op: "save", path, key: opts.key, resolvedKey: null });
    return Promise.resolve();
  },
};

export interface FileWriteOptions {
  /** File mode (e.g. `0o755`). Defaults to the platform default. */
  readonly mode?: number;
}

export const file = {
  /**
   * Write a literal file into the workspace, as an ordered step (it interleaves
   * with `sh` steps — write, then run a command that reads the file). Content is
   * materialized directly by the executor, never through a shell.
   */
  write(path: string, content: string, opts?: FileWriteOptions): Promise<void> {
    requireRecorder("file.write").steps.push({
      shell: false,
      cmd: null,
      raw: null,
      write: { path, content, ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) },
      cwd: ".",
      env: {},
      timeout: null,
    });
    return Promise.resolve();
  },
};

export interface StashOptions {
  /** Glob patterns to include. Omit for everything under the workspace. */
  readonly includes?: readonly string[];
  /** Glob patterns to exclude. */
  readonly excludes?: readonly string[];
}

/** Save a named, ephemeral set of files to pass to a later stage. */
export function stash(name: string, opts?: StashOptions): Promise<void> {
  requireRecorder("stash").stashes.push({
    op: "stash",
    name,
    ...(opts?.includes !== undefined ? { includes: opts.includes } : {}),
    ...(opts?.excludes !== undefined ? { excludes: opts.excludes } : {}),
  });
  return Promise.resolve();
}

/** Restore a previously stashed set into the workspace. */
export function unstash(name: string): Promise<void> {
  requireRecorder("unstash").stashes.push({ op: "unstash", name });
  return Promise.resolve();
}
