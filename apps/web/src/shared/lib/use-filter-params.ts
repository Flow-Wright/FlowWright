/**
 * URL-param filter state — the one place filter/search state lives. WorkspaceRuns
 * already stored its filters in the URL (so an operational view is shareable and
 * survives refresh); this hook generalizes that pattern so every filtered screen
 * behaves the same instead of some using local `useState`.
 *
 * `set` clears the configured `resetKeys` (e.g. a pagination `cursor`) on every
 * change, matching the "changing a filter resets to the first page" behaviour.
 */
import { useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";

export interface FilterParams {
  /** Current value of a managed key ("" when absent). */
  get: (key: string) => string;
  /** Set (or clear, when value is "") a key; also clears `resetKeys`. */
  set: (key: string, value: string) => void;
  /** Clear every managed key and every reset key. */
  reset: () => void;
  /** True when any managed key currently has a value. */
  active: boolean;
}

export function useFilterParams(keys: string[], opts?: { resetKeys?: string[] }): FilterParams {
  const [params, setParams] = useSearchParams();
  const resetKeys = opts?.resetKeys ?? [];

  const get = useCallback((key: string): string => params.get(key) ?? "", [params]);

  const set = useCallback(
    (key: string, value: string): void => {
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        for (const rk of resetKeys) next.delete(rk);
        return next;
      });
    },
    // resetKeys is a stable literal at call sites; join keeps the dep primitive.
    [setParams, resetKeys.join(",")],
  );

  const reset = useCallback((): void => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const k of [...keys, ...resetKeys]) next.delete(k);
      return next;
    });
  }, [setParams, keys.join(","), resetKeys.join(",")]);

  const active = useMemo(() => keys.some((k) => (params.get(k) ?? "") !== ""), [params, keys.join(",")]);

  return { get, set, reset, active };
}
