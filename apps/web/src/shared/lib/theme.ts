/**
 * Theme state. The app is token-driven (see styles.css): setting
 * `document.documentElement.dataset.theme` to `light`/`dark` flips the whole UI.
 *
 * Precedence (mirrors the admin "default + optional lock" model):
 *   enforced(server) > user choice > server default > "dark".
 * A user's choice persists per-device in `localStorage["fw.theme"]`. The server's
 * default + lock arrive from `GET /api/config` and are cached locally so the
 * pre-paint guard in index.html resolves correctly on the next load (no flash).
 * `system` follows the OS via `prefers-color-scheme`, re-applied live on change.
 */
import { create } from "zustand";
import type { ThemeMode } from "@flowwright/api-contract";

const USER_KEY = "fw.theme";
const SERVER_KEY = "fw.theme.serverDefault";
const ENFORCED_KEY = "fw.theme.enforced";

type Concrete = "light" | "dark";
const MODES: readonly string[] = ["light", "dark", "system"];

function readLs(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLs(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* ignore (private mode / sandbox) */ }
}
function asMode(value: string | null): ThemeMode | null {
  return value !== null && MODES.includes(value) ? (value as ThemeMode) : null;
}
function systemTheme(): Concrete {
  try { return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"; } catch { return "dark"; }
}
function resolve(mode: ThemeMode): Concrete {
  return mode === "system" ? systemTheme() : mode;
}
function applyDom(mode: ThemeMode): Concrete {
  const concrete = resolve(mode);
  try { document.documentElement.dataset.theme = concrete; } catch { /* no DOM */ }
  return concrete;
}

interface EffectiveInput {
  enforced: ThemeMode | null;
  mode: ThemeMode | null;
  serverDefault: ThemeMode;
}
function effectiveOf({ enforced, mode, serverDefault }: EffectiveInput): ThemeMode {
  return enforced ?? mode ?? serverDefault;
}

interface ThemeState {
  /** The user's explicit choice, or null when following the server default. */
  mode: ThemeMode | null;
  /** Server-provided default, applied when the user hasn't chosen. */
  serverDefault: ThemeMode;
  /** Admin lock: when set, this theme is forced and the switcher is disabled. */
  enforced: ThemeMode | null;
  /** The mode the switcher should show as active (enforced > user > default). */
  effectiveMode: ThemeMode;
  /** The concrete theme currently applied to <html>. */
  resolved: Concrete;
  /** Whether the per-user switcher is locked by the server. */
  locked: boolean;
  /** Record the user's choice (ignored visually while locked, but remembered). */
  setMode: (mode: ThemeMode) => void;
  /** Apply the server's default + lock (from GET /api/config) and cache them. */
  hydrateServer: (defaultTheme: ThemeMode, enforce: boolean) => void;
}

const initialMode = asMode(readLs(USER_KEY));
const initialServer = asMode(readLs(SERVER_KEY)) ?? "dark";
const initialEnforced = asMode(readLs(ENFORCED_KEY));
const initialEffective = effectiveOf({ enforced: initialEnforced, mode: initialMode, serverDefault: initialServer });

export const useThemeStore = create<ThemeState>((set, get) => ({
  mode: initialMode,
  serverDefault: initialServer,
  enforced: initialEnforced,
  effectiveMode: initialEffective,
  resolved: resolve(initialEffective),
  locked: initialEnforced !== null,
  setMode: (mode) => {
    writeLs(USER_KEY, mode);
    const { enforced, serverDefault } = get();
    const eff = effectiveOf({ enforced, mode, serverDefault });
    set({ mode, effectiveMode: eff, resolved: applyDom(eff) });
  },
  hydrateServer: (defaultTheme, enforce) => {
    const enforced = enforce ? defaultTheme : null;
    writeLs(SERVER_KEY, defaultTheme);
    writeLs(ENFORCED_KEY, enforced);
    const { mode } = get();
    const eff = effectiveOf({ enforced, mode, serverDefault: defaultTheme });
    set({ serverDefault: defaultTheme, enforced, locked: enforced !== null, effectiveMode: eff, resolved: applyDom(eff) });
  },
}));

interface ViewTransition { ready: Promise<void>; }
type StartViewTransition = (callback: () => void) => ViewTransition;

/**
 * Change the theme with a circular reveal (View Transitions API) that grows from
 * `origin` (the click point — e.g. the theme toggle), so the new theme wipes in
 * from that corner. Falls back to an instant swap when the API is unavailable or
 * the user prefers reduced motion.
 */
export function switchTheme(next: ThemeMode, origin?: { x: number; y: number }): void {
  const apply = (): void => { useThemeStore.getState().setMode(next); };
  const start = (document as unknown as { startViewTransition?: StartViewTransition }).startViewTransition;
  let reduce = false;
  try { reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { /* no matchMedia */ }
  if (reduce || typeof start !== "function") { apply(); return; }

  const w = window.innerWidth;
  const h = window.innerHeight;
  const x = origin?.x ?? w - 40; // default: top-right corner (where the account menu lives)
  const y = origin?.y ?? 40;
  const end = Math.hypot(Math.max(x, w - x), Math.max(y, h - y));
  const opts: KeyframeAnimationOptions & { pseudoElement: string } = {
    duration: 440, easing: "ease-in-out", pseudoElement: "::view-transition-new(root)",
  };

  const transition = start.call(document, apply);
  void transition.ready
    .then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${end}px at ${x}px ${y}px)`] },
        opts,
      );
    })
    .catch(() => { /* transition skipped or interrupted — the theme still applied */ });
}

/**
 * Apply the current effective theme and keep `system` in sync with the OS.
 * Call once on app mount; returns a cleanup that removes the OS listener.
 */
export function initTheme(): () => void {
  const apply = (): void => {
    const eff = effectiveOf(useThemeStore.getState());
    useThemeStore.setState({ resolved: applyDom(eff) });
  };
  apply();
  let mql: MediaQueryList | null = null;
  const onChange = (): void => {
    if (effectiveOf(useThemeStore.getState()) === "system") apply();
  };
  try {
    mql = window.matchMedia("(prefers-color-scheme: dark)");
    mql.addEventListener("change", onChange);
  } catch { /* matchMedia unavailable */ }
  return () => { try { mql?.removeEventListener("change", onChange); } catch { /* ignore */ } };
}
