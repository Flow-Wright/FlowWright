/**
 * Chrome state shared between App (which owns the #app grid, top bar, and the
 * collapse/drawer toggles) and the per-context shells (workspace, admin) that
 * render their own `<aside class="sidebar">` into the grid. The shells read this
 * to mirror the collapsed icon-rail and the narrow-screen drawer state.
 */
import { createContext, useContext } from "react";

export interface ShellLayout {
  /** Collapsed icon-rail (desktop). */
  collapsed: boolean;
  /** Off-canvas nav drawer open (narrow screens). */
  navOpen: boolean;
  /** Close the drawer (e.g. after following a nav link). */
  closeNav: () => void;
}

const ShellLayoutContext = createContext<ShellLayout>({ collapsed: false, navOpen: false, closeNav: () => {} });

export const ShellLayoutProvider = ShellLayoutContext.Provider;

export function useShellLayout(): ShellLayout {
  return useContext(ShellLayoutContext);
}
