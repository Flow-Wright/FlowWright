/**
 * Instance-administration shell: the `/admin` surface for global
 * operations, visually and structurally distinct from a workspace. Instance
 * admins only — other principals are redirected to their workspace entry.
 */
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useMeQuery } from "../shared/lib/query";
import { ErrorBoundary } from "../shared/ui/ErrorBoundary";
import { PageTransition } from "../shared/ui/PageTransition";
import { AdminSidebar } from "./AdminSidebar";

export function AdminShell(): JSX.Element {
  const me = useMeQuery().data;
  const { pathname } = useLocation();
  // Wait for /api/me before deciding, so we don't bounce an admin mid-load.
  if (me === undefined) return <main className="detail full" />;
  if (me.role !== "admin") return <Navigate to="/" replace />;
  // Settings and the standalone Users page use carded surfaces that require the
  // --set-* token scope from .detail-canvas.
  const useDesignCanvas = pathname.startsWith("/admin/settings") || pathname.startsWith("/admin/users");
  return (
    <>
      <AdminSidebar />
      <main className={`detail${useDesignCanvas ? " detail-canvas" : ""}`}>
        {/* Content transitions on navigation; sidebar persists. ErrorBoundary is
            keyed by path so a page error resets on navigation. */}
        <PageTransition pathKey={pathname}>
          <ErrorBoundary key={pathname}><Outlet /></ErrorBoundary>
        </PageTransition>
      </main>
    </>
  );
}
