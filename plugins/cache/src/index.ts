/**
 * @flowwright/plugin-cache — ergonomic wrappers over the `@flowwright/core`
 * cache primitives.
 *
 * `cache.restore`/`cache.save` remain the primitives; this package packages the
 * common dance — content-hash a lockfile, restore, run the producing command,
 * save — into one call. Restores happen before the stage's steps and saves after
 * (the steps themselves always run; a warm cache just makes them fast).
 */
import { cache, hashFiles, stage } from "@flowwright/core";
import type { StageDefinition, StageOptions } from "@flowwright/core";

/** Options for {@link withCache} / {@link cachedStage}. */
export interface WithCacheOptions {
  /** Path to cache, e.g. `node_modules`. */
  path: string;
  /** File pattern(s) whose content keys the cache, e.g. `pnpm-lock.yaml`. */
  keyFiles: string | string[];
  /** Key prefix. Default: the cached path, slugified. */
  prefix?: string;
}

function keyPrefix(opts: WithCacheOptions): string {
  return opts.prefix ?? opts.path.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * Bracket `body` with a content-keyed cache restore/save:
 * `restore(path, key)` → `body()` → `save(path, key)`, where
 * `key = <prefix>-<hashFiles(keyFiles)>`.
 */
export async function withCache(opts: WithCacheOptions, body: () => Promise<void>): Promise<void> {
  const key = `${keyPrefix(opts)}-${await hashFiles(opts.keyFiles)}`;
  await cache.restore(opts.path, { key });
  await body();
  await cache.save(opts.path, { key });
}

/** Options for {@link cachedStage}: cache options plus the usual stage knobs. */
export interface CachedStageOptions extends WithCacheOptions, Omit<StageOptions, "run"> {}

/** A stage whose body runs inside {@link withCache}. */
export function cachedStage(name: string, opts: CachedStageOptions, body: () => Promise<void>): StageDefinition {
  const { path, keyFiles, prefix, ...stageOpts } = opts;
  const cacheOpts: WithCacheOptions = { path, keyFiles, ...(prefix !== undefined ? { prefix } : {}) };
  return stage(name, { ...stageOpts, run: () => withCache(cacheOpts, body) });
}
