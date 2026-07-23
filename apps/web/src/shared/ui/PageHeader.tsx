/**
 * The one page header. Generalizes the `ProjectLayout` header (the richest one in
 * the app) so every page renders the same shape — optional breadcrumbs, a single
 * `<h1>`, an optional identity dot / badge, a subtitle or meta row, a right-hand
 * action cluster, and an optional sub-nav tab row. Replaces the five ad-hoc header
 * shapes (h1+intro, h1+scope-subtitle, KPI-strip-no-heading, h2-only, h3-section,
 * non-heading span) and standardizes the "always an h1, breadcrumbs on owned
 * pages" rule.
 */
import { NavLink } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Dot } from "./Pill";
import { Breadcrumbs, type Crumb } from "../../layout/Breadcrumbs";

export interface PageTab {
  to: string;
  label: string;
  /** Match the route exactly (for the index/overview tab). */
  end?: boolean;
}

interface PageHeaderProps {
  breadcrumbs?: Crumb[];
  title: React.ReactNode;
  /** Status key for a leading identity dot (e.g. a project's last-run status). */
  statusDot?: string;
  /** Small badge shown after the title (e.g. "archived"). */
  badge?: React.ReactNode;
  /** Intro paragraph or scope subtitle rendered under the title. */
  subtitle?: React.ReactNode;
  /** Dense meta row under the title (e.g. repo · branch · file). */
  meta?: React.ReactNode;
  /** Right-aligned action cluster (buttons/links). */
  actions?: React.ReactNode;
  /** Optional sub-navigation tab row. */
  tabs?: PageTab[];
}

export function PageHeader({ breadcrumbs, title, statusDot, badge, subtitle, meta, actions, tabs }: PageHeaderProps): JSX.Element {
  const { t } = useTranslation("common");
  return (
    <header className="page-header">
      {breadcrumbs && breadcrumbs.length > 0 && <Breadcrumbs items={breadcrumbs} />}
      <div className="page-header-bar">
        <div className="page-header-title">
          {statusDot !== undefined && <Dot status={statusDot} />}
          <h1>{title}</h1>
          {badge}
        </div>
        {actions && <div className="page-header-actions">{actions}</div>}
      </div>
      {subtitle && <p className="page-header-subtitle">{subtitle}</p>}
      {meta && <div className="page-header-meta">{meta}</div>}
      {tabs && tabs.length > 0 && (
        <nav className="page-header-tabs" aria-label={t("navigation.section")}>
          {tabs.map((t) => (
            <NavLink key={t.to} to={t.to} end={t.end ?? false} className={({ isActive }) => `subtab ${isActive ? "active" : ""}`}>
              {t.label}
            </NavLink>
          ))}
        </nav>
      )}
    </header>
  );
}
