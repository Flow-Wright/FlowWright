import { Link, Navigate } from "react-router-dom";
import { useMeQuery, useWorkspacesQuery } from "../../shared/lib/query";
import { migrateWorkspacePreference } from "../../shared/lib/workspace";
import { StateView } from "../../shared/ui/StateView";
import { WorkspacesPage } from "./WorkspacesPage";
import { useTranslation } from "react-i18next";

export function WorkspaceEntryPage(): JSX.Element {
  const { t } = useTranslation("workspaces");
  const workspacesQuery = useWorkspacesQuery();
  const meQuery = useMeQuery();
  const me = meQuery.data;
  // Wait for the principal too: the preference store is keyed by me.id, so
  // resolving before it loads would read the wrong (empty) namespace and flash.
  if (workspacesQuery.isLoading || meQuery.isLoading) return <StateView state={{ kind: "loading", message: t("inventory.loading") }} />;
  if (workspacesQuery.isError) return <StateView state={{ kind: "error", message: t("inventory.loadError") }} />;
  const workspaces = workspacesQuery.data ?? [];
  const preferred = migrateWorkspacePreference(workspaces, me?.id);
  if (workspaces.length === 1) return <Navigate to={`/w/${encodeURIComponent(workspaces[0]!.slug)}`} replace />;
  if (workspaces.length > 1) {
    const target = workspaces.find((w) => w.slug === preferred);
    return target ? <Navigate to={`/w/${encodeURIComponent(target.slug)}`} replace /> : <Navigate to="/home" replace />;
  }
  if (me?.role === "admin" || me?.open === true) return <WorkspacesPage />;
  return <div><h2>{t("entry.required")}</h2><p className="meta">{t("entry.invitation")}</p><Link to="/profile">{t("entry.profile")}</Link></div>;
}
