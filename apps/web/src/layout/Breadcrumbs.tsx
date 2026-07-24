/**
 * Hierarchy breadcrumbs: every owned detail page exposes its place in
 * Instance / Workspace / Project / Run. Navigation and context, not decoration —
 * each crumb except the last links to its level.
 */
import { Fragment } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";

export interface Crumb {
  label: string;
  to?: string;
}

export function Breadcrumbs({ items }: { items: Crumb[] }): JSX.Element {
  const { t } = useTranslation("shell");
  return (
    <nav className="crumbs" aria-label={t("breadcrumb")}>
      {items.map((c, i) => {
        const last = i === items.length - 1;
        return (
          <Fragment key={`${c.label}-${i}`}>
            {c.to && !last ? <Link to={c.to} className="crumb-link">{c.label}</Link> : <span className="crumb-current" aria-current={last ? "page" : undefined}>{c.label}</span>}
            {!last && <span className="crumb-sep" aria-hidden="true">/</span>}
          </Fragment>
        );
      })}
    </nav>
  );
}
