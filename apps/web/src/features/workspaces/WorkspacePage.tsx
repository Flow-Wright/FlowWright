/**
 * Instance-admin workspace inspector: the omnibus view of any one
 * workspace at `/admin/workspaces/:id`, composing the shared sections. Operators
 * working inside a workspace use the routed shell pages under `/w/:slug/...`
 * instead; this surface is for instance administrators reviewing a workspace by
 * id, including ones they are not a member of. A header and KPI row lead into a
 * two-column section layout.
 */
import { Link, Navigate, useParams } from "react-router-dom";
import "../../styles/admin.css";
import { ArrowRight, ChevronRight } from "lucide-react";
import type { WorkspaceWithRoleDto } from "@flowwright/api-contract";
import { useWorkspaceQuery, useWorkspaceUsageQuery } from "../../shared/lib/query";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { roleLabel } from "./WorkspacesPage";
import { AuditSection, CredentialsSection, MembersSection, ProjectsSection, SettingsSection, UsageKpis } from "./sections";
import { useTranslation } from "react-i18next";
import { initials } from "../../shared/lib/identity";

export function WorkspacePage(): JSX.Element {
  const { workspaceId } = useParams();
  if (!workspaceId) return <Navigate to="/admin/workspaces" replace />;
  return <WorkspaceDetail workspaceId={workspaceId} />;
}

function WorkspaceDetail({ workspaceId }: { workspaceId: string }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const query = useWorkspaceQuery(workspaceId);
  const ws: WorkspaceWithRoleDto | null = query.data ?? null;
  const usage = useWorkspaceUsageQuery(workspaceId, true).data;
  if (ws === null) {
    const state = resolveState({
      isLoading: query.isLoading,
      error: query.error,
      messages: { loading: t("detail.loading"), notFound: t("detail.notFound"), error: t("detail.loadError") },
    });
    return <StateView state={state} />;
  }
  const isAdmin = ws.capabilities.manageSettings || ws.capabilities.archiveWorkspace;

  return (
    <div className="wsd">
      <nav className="wsd-crumb" aria-label={t("breadcrumb", { ns: "shell" })}>
        <Link to="/admin/workspaces">{t("title")}</Link>
        <ChevronRight className="icon" aria-hidden="true" />
        <span>{ws.name}</span>
      </nav>

      <div className="wsd-head">
        <span className="wsd-avatar" aria-hidden="true">{initials(ws.name)}</span>
        <div className="wsd-head-main">
          <div className="wsd-title-row">
            <h1 className="wsd-title">{ws.name}</h1>
            <code className="wsd-slug">{ws.slug}</code>
            <span className="badge">{roleLabel(ws.role)}</span>
            {ws.archived && <span className="badge">{t("archived")}</span>}
          </div>
          <p className="wsd-sub">{t("detail.reviewing", { id: ws.id })}</p>
        </div>
        <Link className="wsd-enter" to={`/w/${encodeURIComponent(ws.slug)}`}>{t("detail.enter")} <ArrowRight className="icon" aria-hidden="true" /></Link>
      </div>

      <UsageKpis usage={usage} quotaBytes={ws.artifactQuotaBytes} />

      <div className="wsd-cols">
        <div className="wsd-col">
          <ProjectsSection workspace={ws} />
          {ws.capabilities.manageMembers && <MembersSection workspaceId={workspaceId} />}
          <AuditSection workspaceId={workspaceId} slug={ws.slug} />
        </div>
        <div className="wsd-col">
          {isAdmin && <SettingsSection workspace={ws} />}
          {ws.capabilities.manageCredentials && <CredentialsSection workspace={ws} />}
        </div>
      </div>
    </div>
  );
}
