/**
 * Subtle screen-change transition for the routed content area (never the sidebar,
 * which keeps its own animated indicator). The incoming screen fades and rises a
 * few pixels into place; keyed by pathname so it replays on each navigation but
 * NOT on query-param changes (filters/pagination). Reduced-motion: no animation.
 */
export function PageTransition({ pathKey, children }: { pathKey: string; children: React.ReactNode }): JSX.Element {
  return (
    <div
      key={pathKey}
      className="page-transition"
    >
      {children}
    </div>
  );
}
