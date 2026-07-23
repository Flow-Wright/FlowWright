/**
 * Workspace application shell: renders the workspace sidebar and
 * the scoped main area for everything under `/w/:workspaceSlug`. Mounted inside
 * WorkspaceProvider, so the active workspace is always resolved here. An archived
 * workspace stays readable behind a banner; mutations are disabled server-side.
 */
import { Outlet, useLocation } from "react-router-dom";
import { Archive } from "lucide-react";
import { useWorkspaceContext } from "../shared/lib/workspace-context";
import { ErrorBoundary } from "../shared/ui/ErrorBoundary";
import { PageTransition } from "../shared/ui/PageTransition";
import { WorkspaceSidebar } from "./WorkspaceSidebar";
import { useTranslation } from "react-i18next";

export function WorkspaceShell(): JSX.Element {
  const { t } = useTranslation("workspaces");
  const ws = useWorkspaceContext();
  const { pathname } = useLocation();
  return (
    <>
      <WorkspaceSidebar />
      <main className="detail">
        {ws.archived && (
          <div className="archived-banner" role="status">
            <Archive className="icon" aria-hidden="true" />
            {t("archivedBanner")}
          </div>
        )}
        {/* Content transitions on navigation (the sidebar stays put); the
            ErrorBoundary is keyed by path so a page error resets on navigation. */}
        <PageTransition pathKey={pathname}>
          <ErrorBoundary key={pathname}>
            <Outlet />
          </ErrorBoundary>
        </PageTransition>
      </main>
    </>
  );
}
