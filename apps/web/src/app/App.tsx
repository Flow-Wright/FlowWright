import { lazy, Suspense, useCallback, useEffect, useState, type ComponentType, type LazyExoticComponent } from "react";
import { Navigate, Outlet, Route, Routes, useLocation, useMatch, useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ApiRequestError } from "../shared/lib/api";
import { useConfigQuery, useMeQuery } from "../shared/lib/query";
import { initTheme, useThemeStore } from "../shared/lib/theme";
import { i18n } from "../i18n";
import { readDeviceTimeZone, resolveTimeZone, setDisplayTimeZone } from "../i18n/format";
import { browserLocale, readDeviceLocale, resolveLocale } from "../i18n/locale";
import { TopBar } from "../layout/TopBar";
import { InsecureBanner } from "../layout/InsecureBanner";
import { AnnouncementBanners } from "../layout/AnnouncementBanners";
import { ShellLayoutProvider } from "../layout/shell-context";
import { ScrollToTopButton } from "../layout/ScrollToTopButton";
import { WorkspaceShell } from "../layout/WorkspaceShell";
import { AdminShell } from "../layout/AdminShell";
import { PublicTopBar } from "../layout/PublicTopBar";
import { ErrorBoundary } from "../shared/ui/ErrorBoundary";
import { BeaverLoader } from "../shared/ui/BeaverLoader";
import { Notifications } from "../shared/ui/Notifications";
import { SystemDown } from "../features/system-down/SystemDown";
import { WorkspaceProvider } from "../shared/lib/workspace-context";

function lazyNamed(loader: () => Promise<Record<string, unknown>>, name: string): LazyExoticComponent<ComponentType<any>> {
  return lazy(async () => ({ default: (await loader())[name] as ComponentType<any> }));
}

const AuditPage = lazyNamed(() => import("../features/audit/AuditPage"), "AuditPage");
const CredentialsPage = lazyNamed(() => import("../features/credentials/CredentialsPage"), "CredentialsPage");
const ComparePage = lazyNamed(() => import("../features/runs/ComparePage"), "ComparePage");
const LoginPage = lazyNamed(() => import("../features/auth/LoginPage"), "LoginPage");
const RegisterPage = lazyNamed(() => import("../features/auth/RegisterPage"), "RegisterPage");
const SetupFlow = lazyNamed(() => import("../features/auth/SetupFlow"), "SetupFlow");
const NotFoundPage = lazyNamed(() => import("../features/not-found/NotFoundPage"), "NotFoundPage");
const ProjectLayout = lazyNamed(() => import("../features/projects/ProjectLayout"), "ProjectLayout");
const ProjectOverviewPage = lazyNamed(() => import("../features/projects/ProjectOverviewPage"), "ProjectOverviewPage");
const ProjectRunsPage = lazyNamed(() => import("../features/projects/ProjectRunsPage"), "ProjectRunsPage");
const ProjectBranchesPage = lazyNamed(() => import("../features/projects/ProjectBranchesPage"), "ProjectBranchesPage");
const ProjectCredentialsPage = lazyNamed(() => import("../features/projects/ProjectCredentialsPage"), "ProjectCredentialsPage");
const ProjectTriggersPage = lazyNamed(() => import("../features/projects/ProjectTriggersPage"), "ProjectTriggersPage");
const ProjectHistoryPage = lazyNamed(() => import("../features/projects/ProjectHistoryPage"), "ProjectHistoryPage");
const ProjectsPage = lazyNamed(() => import("../features/projects/ProjectsPage"), "ProjectsPage");
const NewProjectPage = lazyNamed(() => import("../features/projects/NewProjectPage"), "NewProjectPage");
const LegacyProjectRedirect = lazyNamed(() => import("../features/projects/LegacyProjectRedirect"), "LegacyProjectRedirect");
const WorkspacesPage = lazyNamed(() => import("../features/workspaces/WorkspacesPage"), "WorkspacesPage");
const WorkspacePage = lazyNamed(() => import("../features/workspaces/WorkspacePage"), "WorkspacePage");
const WorkspaceEntryPage = lazyNamed(() => import("../features/workspaces/WorkspaceEntryPage"), "WorkspaceEntryPage");
const WorkspaceSelectPage = lazyNamed(() => import("../features/workspaces/WorkspaceSelectPage"), "WorkspaceSelectPage");
const WorkspaceOverviewPage = lazyNamed(() => import("../features/workspaces/WorkspaceOverviewPage"), "WorkspaceOverviewPage");
const WorkspaceMembersPage = lazyNamed(() => import("../features/workspaces/WorkspaceMembersPage"), "WorkspaceMembersPage");
const WorkspaceCredentialsPage = lazyNamed(() => import("../features/workspaces/WorkspaceCredentialsPage"), "WorkspaceCredentialsPage");
const WorkspaceActivityPage = lazyNamed(() => import("../features/workspaces/WorkspaceActivityPage"), "WorkspaceActivityPage");
const WorkspaceSettingsPage = lazyNamed(() => import("../features/workspaces/WorkspaceSettingsPage"), "WorkspaceSettingsPage");
const WorkspaceIntegrationsPage = lazyNamed(() => import("../features/integrations/WorkspaceIntegrationsPage"), "WorkspaceIntegrationsPage");
const WorkspaceInstallationPage = lazyNamed(() => import("../features/integrations/WorkspaceInstallationPage"), "WorkspaceInstallationPage");
const AdminOverviewPage = lazyNamed(() => import("../features/admin/AdminOverviewPage"), "AdminOverviewPage");
const AnnouncementsPage = lazyNamed(() => import("../features/admin/AnnouncementsPage"), "AnnouncementsPage");
const AnnouncementEditorPage = lazyNamed(() => import("../features/admin/AnnouncementEditorPage"), "AnnouncementEditorPage");
const UsersSettings = lazyNamed(() => import("../features/settings/UsersSettings"), "UsersSettings");
const ProfilePage = lazyNamed(() => import("../features/auth/ProfilePage"), "ProfilePage");
const InboxPage = lazyNamed(() => import("../features/notifications/InboxPage"), "InboxPage");
const GettingStartedPage = lazyNamed(() => import("../features/onboarding/GettingStartedPage"), "GettingStartedPage");
const RunPage = lazyNamed(() => import("../features/runs/RunPage"), "RunPage");
const ProjectRunPage = lazyNamed(() => import("../features/runs/RunPage"), "ProjectRunPage");
const WorkspaceRunsPage = lazyNamed(() => import("../features/runs/WorkspaceRunsPage"), "WorkspaceRunsPage");
const LegacyRunRedirect = lazyNamed(() => import("../features/runs/LegacyRunRedirect"), "LegacyRunRedirect");
const SettingsIndex = lazyNamed(() => import("../features/settings/SettingsIndex"), "SettingsIndex");
const SourceControlProviders = lazyNamed(() => import("../features/settings/SourceControlProviders"), "SourceControlProviders");
const WorkersPage = lazyNamed(() => import("../features/workers/WorkersPage"), "WorkersPage");
const WorkerDetailPage = lazyNamed(() => import("../features/workers/WorkerDetailPage"), "WorkerDetailPage");

/** A global, sidebar-less page (login-adjacent surfaces: workspace entry,
 * selection, profile, run detail, not-found). It spans the grid's detail area.
 * Its error boundary is keyed by path so a page error doesn't wedge navigation. */
function GlobalPage({ children }: { children: JSX.Element }): JSX.Element {
  const { pathname } = useLocation();
  return <main className="detail full"><ErrorBoundary key={pathname}>{children}</ErrorBoundary></main>;
}

export function App(): JSX.Element {
  const navigate = useNavigate();
  const location = useLocation();
  const meQuery = useMeQuery();
  const serverUi = useConfigQuery().data?.ui;
  const hydrateTheme = useThemeStore((s) => s.hydrateServer);
  // Keep the OS-following ("system") theme live, then apply any server default/lock.
  useEffect(() => initTheme(), []);
  useEffect(() => {
    if (serverUi !== undefined) hydrateTheme(serverUi.defaultTheme, serverUi.enforceTheme);
  }, [serverUi?.defaultTheme, serverUi?.enforceTheme, hydrateTheme]);
  useEffect(() => { const diagnostic = new URLSearchParams(location.search).get("pseudo"); if (diagnostic === "en-XA" || diagnostic === "ar-XB") return; const locale = resolveLocale({ profile: meQuery.data?.locale, device: readDeviceLocale(), browser: browserLocale(), server: serverUi?.defaultLocale }); if (i18n.resolvedLanguage !== locale) void i18n.changeLanguage(locale); }, [meQuery.data?.locale, serverUi?.defaultLocale, location.search]);
  // Apply the display timezone: account > device > server default > browser zone.
  useEffect(() => { setDisplayTimeZone(resolveTimeZone({ account: meQuery.data?.timezone, device: readDeviceTimeZone(), server: serverUi?.defaultTimezone })); }, [meQuery.data?.timezone, serverUi?.defaultTimezone]);

  // Off-canvas nav drawer on narrow screens; always visible on desktop via CSS.
  const [navOpen, setNavOpen] = useState(false);
  // Collapsed icon-rail (desktop). App owns it so #app can match the sidebar
  // width; the choice persists across reloads.
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("fw.sidebar.collapsed") === "1"; } catch { return false; }
  });
  const toggleCollapsed = (): void =>
    setCollapsed((v) => {
      const next = !v;
      try { localStorage.setItem("fw.sidebar.collapsed", next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });

  // The chrome (collapsible rail, drawer) only applies on routes that render a
  // sidebar — the workspace and admin shells.
  const hasSidebar = location.pathname.startsWith("/w/") || location.pathname.startsWith("/admin");
  const activeWorkspaceSlug = useMatch("/w/:workspaceSlug/*")?.params.workspaceSlug;

  // A configured server gates reads behind auth; a network failure on /api/me
  // (not an HTTP status) means the server is unreachable.
  const connected = !(meQuery.error && !(meQuery.error instanceof ApiRequestError));

  const selectRun = useCallback((id: string): void => {
    // Stay inside the active workspace when one is in scope; the run is owned by it.
    navigate(activeWorkspaceSlug ? `/w/${encodeURIComponent(activeWorkspaceSlug)}/runs/${encodeURIComponent(id)}` : `/runs/${encodeURIComponent(id)}`);
  }, [activeWorkspaceSlug, navigate]);

  // Close the drawer whenever the route changes (a nav link was followed).
  useEffect(() => {
    setNavOpen(false);
  }, [location.pathname]);

  // A configured server gates reads behind auth, so a signed-out session gets
  // 401 on /api/me and every data query. Send it to the login page.
  const meUnauthorized = meQuery.error instanceof ApiRequestError && meQuery.error.status === 401;
  // A user signed in with a temporary password must change it before anything else.
  const mustChangePassword = meQuery.data?.forcePasswordChange === true;
  // A policy-covered user without MFA gets a session restricted to enrollment
  // send them to the profile security flow until they enroll.
  const mustEnrollMfa = meQuery.data?.mfaEnrollmentRequired === true;
  // An untouched first-run instance reports `setupRequired` (a 200 on /api/me while
  // still unauthenticated) — send it to the onboarding wizard instead of login.
  const setupRequired = meQuery.data?.setupRequired === true;
  // Server unreachable (network error on /api/me, not an HTTP status): a
  // full-screen takeover that auto-reconnects. Takes precedence over login and
  // the app shell — nothing works while the control plane is down.
  if (!connected) {
    return (
      <div className="auth-shell">
        <SystemDown me={meQuery} />
      </div>
    );
  }

  // Setup takes precedence over every public auth surface once the server says
  // first-run bootstrap is still incomplete.
  if (setupRequired && location.pathname !== "/setup") {
    return <Navigate to="/setup" replace />;
  }

  // Every unauthenticated surface (setup, sign-in, registration) is a standalone
  // full-screen view sharing one shell: a consistent public top bar (brand +
  // language) over the page.
  const publicShell = (page: JSX.Element): JSX.Element => (
    <div className="auth-shell">
      <PublicTopBar />
      <Notifications />
      {page}
    </div>
  );

  // First-run onboarding is a standalone full-screen view, like sign-in.
  if (location.pathname === "/setup") return publicShell(<SetupFlow />);
  // The sign-in page is a standalone full-screen view — no sidebar/app shell.
  if (location.pathname === "/login") return publicShell(<LoginPage />);
  // Self-service registration — a standalone full-screen view like sign-in.
  if (location.pathname === "/register") return publicShell(<RegisterPage />);

  // Do not mount the private shell (and its operational queries) until the
  // session gate has resolved. Redirects are declarative so no private route
  // gets one transient render before an effect runs.
  if (meQuery.isPending) {
    return <BeaverLoader variant="page" />;
  }
  if (meUnauthorized) return <Navigate to="/login" replace />;
  if ((mustChangePassword || mustEnrollMfa) && location.pathname !== "/profile") return <Navigate to="/profile" replace />;

  // Post-login onboarding is a standalone full-screen view like setup — centered,
  // no app shell — but it needs the authenticated (admin) session, so it renders
  // after the auth gate rather than in the public block above.
  if (location.pathname === "/getting-started") {
    return publicShell(
      <Suspense fallback={<BeaverLoader variant="panel" />}>
        <GettingStartedPage />
      </Suspense>,
    );
  }

  return (
    <ShellLayoutProvider value={{ collapsed, navOpen, closeNav: () => setNavOpen(false) }}>
      <div id="app" className={collapsed ? "rail" : ""}>
        <Notifications />
        <TopBar me={meQuery} navOpen={navOpen} hasSidebar={hasSidebar} onMenuToggle={() => setNavOpen(true)} />
        <div className="banner-stack">
          {meQuery.data?.open === true && <InsecureBanner />}
          <AnnouncementBanners />
        </div>
        <div className={`scrim ${navOpen ? "show" : ""}`} aria-hidden="true" onClick={() => setNavOpen(false)} />
        {hasSidebar && (
          <button
            type="button"
            className="sidebar-collapse"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-pressed={collapsed}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={toggleCollapsed}
          >
            {collapsed ? <ChevronRight className="icon" aria-hidden="true" /> : <ChevronLeft className="icon" aria-hidden="true" />}
          </button>
        )}
        <Suspense fallback={<main className="detail full"><BeaverLoader variant="panel" /></main>}>
          <Routes>
            {/* Global, sidebar-less surfaces. */}
            <Route path="/" element={<GlobalPage><WorkspaceEntryPage /></GlobalPage>} />
            <Route path="/home" element={<GlobalPage><WorkspaceSelectPage /></GlobalPage>} />
            <Route path="/profile" element={<GlobalPage><ProfilePage /></GlobalPage>} />
            <Route path="/notifications" element={<GlobalPage><InboxPage /></GlobalPage>} />
            {/* Legacy run deep links resolve their workspace and redirect to the canonical scoped URL. */}
            <Route path="/runs/:runId" element={<GlobalPage><LegacyRunRedirect /></GlobalPage>} />
            <Route path="/runs/:runId/compare" element={<GlobalPage><LegacyRunRedirect /></GlobalPage>} />

            {/* Workspace application shell. */}
            <Route path="/w/:workspaceSlug" element={<WorkspaceProvider><WorkspaceShell /></WorkspaceProvider>}>
              <Route index element={<WorkspaceOverviewPage />} />
              <Route path="projects" element={<ProjectsPage />} />
              <Route path="projects/new" element={<NewProjectPage />} />
              <Route path="projects/:projectId" element={<ProjectLayout />}>
                <Route index element={<ProjectOverviewPage />} />
                <Route path="runs" element={<ProjectRunsPage />} />
                <Route path="branches" element={<ProjectBranchesPage />} />
                <Route path="credentials" element={<ProjectCredentialsPage />} />
                <Route path="triggers" element={<ProjectTriggersPage />} />
                <Route path="history" element={<ProjectHistoryPage />} />
              </Route>
              <Route path="runs" element={<WorkspaceRunsPage />} />
              <Route path="projects/:projectId/runs/:runNumber" element={<ProjectRunPage onSelectRun={selectRun} />} />
              <Route path="runs/:runId" element={<RunPage onSelectRun={selectRun} />} />
              <Route path="runs/:runId/compare" element={<ComparePage />} />
              <Route path="credentials" element={<WorkspaceCredentialsPage />} />
              <Route path="profile" element={<ProfilePage />} />
              <Route path="notifications" element={<InboxPage />} />
              <Route path="members" element={<WorkspaceMembersPage />} />
              <Route path="integrations" element={<WorkspaceIntegrationsPage />} />
              <Route path="integrations/:installationId" element={<WorkspaceInstallationPage />} />
              <Route path="activity" element={<WorkspaceActivityPage />} />
              <Route path="settings" element={<WorkspaceSettingsPage />} />
            </Route>

            {/* Instance-administration shell (admin-only, gated inside AdminShell). */}
            <Route path="/admin" element={<AdminShell />}>
              <Route index element={<AdminOverviewPage />} />
              <Route path="workspaces" element={<WorkspacesPage />} />
              <Route path="workspaces/:workspaceId" element={<WorkspacePage />} />
              <Route path="workers" element={<WorkersPage />} />
              <Route path="workers/:workerId" element={<WorkerDetailPage />} />
              <Route path="users" element={<UsersSettings />} />
              <Route path="credentials" element={<CredentialsPage />} />
              <Route path="announcements" element={<AnnouncementsPage />} />
              <Route path="announcements/new" element={<AnnouncementEditorPage />} />
              <Route path="announcements/:id/edit" element={<AnnouncementEditorPage />} />
              <Route path="source-control" element={<SourceControlProviders />} />
              <Route path="audit" element={<AuditPage />} />
              <Route path="profile" element={<ProfilePage />} />
              <Route path="notifications" element={<InboxPage />} />
              <Route path="settings" element={<SettingsIndex />} />
              <Route path="settings/:section" element={<SettingsIndex />} />
            </Route>

            {/* Legacy redirects to canonical locations. */}
            <Route path="/projects" element={<Navigate to="/" replace />} />
            <Route path="/projects/:projectId" element={<GlobalPage><LegacyProjectRedirect /></GlobalPage>} />
            <Route path="/runs" element={<Navigate to="/" replace />} />
            <Route path="/dashboard" element={<Navigate to="/" replace />} />
            <Route path="/workspaces" element={<Navigate to="/admin/workspaces" replace />} />
            <Route path="/workspaces/:workspaceId" element={<LegacyAdminRedirect />} />
            <Route path="/workers" element={<Navigate to="/admin/workers" replace />} />
            <Route path="/workers/:workerId" element={<LegacyAdminRedirect />} />
            <Route path="/credentials" element={<Navigate to="/admin/credentials" replace />} />
            <Route path="/audit" element={<Navigate to="/admin/audit" replace />} />
            <Route path="/settings" element={<Navigate to="/admin/settings" replace />} />
            <Route path="/settings/:section" element={<LegacyAdminRedirect />} />

            <Route path="*" element={<GlobalPage><NotFoundPage /></GlobalPage>} />
          </Routes>
        </Suspense>
        <ScrollToTopButton />
      </div>
    </ShellLayoutProvider>
  );
}

/** Old instance routes (`/workspaces/:id`, `/workers/:id`, `/settings/:section`)
 * → their canonical `/admin`-prefixed location. */
function LegacyAdminRedirect(): JSX.Element {
  const { pathname } = useLocation();
  return <Navigate to={`/admin${pathname}`} replace />;
}
