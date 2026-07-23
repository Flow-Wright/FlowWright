/**
 * File watching for `flow run --watch`. Watches the project recursively, ignores
 * generated/VCS dirs, and debounces bursts of changes into a single trigger.
 */
import { watch } from "node:fs";
import { resolve } from "node:path";

const IGNORED_DIRS = new Set([".flowwright", ".git", "node_modules", "dist", "coverage", ".next", ".turbo", ".cache"]);

/** Whether a (relative) changed path should be ignored. */
export function shouldIgnore(relPath: string): boolean {
  return relPath.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment));
}

export interface Watcher {
  close(): void;
}

/** Watch `cwd` recursively; call `onChange` (debounced) on a relevant change. */
export function watchProject(cwd: string, onChange: () => void, debounceMs = 150): Watcher {
  let timer: NodeJS.Timeout | undefined;
  const watcher = watch(resolve(cwd), { recursive: true }, (_event, filename) => {
    if (filename === null) return;
    if (shouldIgnore(filename.toString())) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(onChange, debounceMs);
  });
  return {
    close() {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}
