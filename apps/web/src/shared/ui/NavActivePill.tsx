/**
 * The sliding active-highlight for sidebar nav lists. Rendered inside the active
 * `NavLink` (via its render-prop); framer's shared-layout animation (`layoutId`)
 * slides the pill from the previously-active item to the newly-active one as the
 * route changes, instead of the highlight snapping.
 *
 * Each independent indicator group needs its own `layoutId` (e.g. the main nav and
 * the projects list can both have an active item at once). Reduced-motion: the pill
 * appears instantly (no slide).
 */
export function NavActivePill({ layoutId }: { layoutId: string }): JSX.Element {
  return <span className="nav-active-bg" data-layout-group={layoutId} aria-hidden="true" />;
}
