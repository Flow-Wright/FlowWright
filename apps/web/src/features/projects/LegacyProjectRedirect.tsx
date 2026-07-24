import { Navigate, useParams } from "react-router-dom";
import { useProjectQuery, useWorkspacesQuery } from "../../shared/lib/query";
import { StateView } from "../../shared/ui/StateView";

export function LegacyProjectRedirect(): JSX.Element {
  const { projectId = "" } = useParams();
  const project = useProjectQuery(projectId);
  const workspaces = useWorkspacesQuery();
  if (project.isLoading || workspaces.isLoading) return <StateView state={{ kind: "loading", message: "Locating project…" }} />;
  if (project.isError || !project.data) return <StateView state={{ kind: "notfound", message: "Project not found — or you don't have access." }} />;
  const workspace = workspaces.data?.find((w) => w.id === project.data.project.workspaceId);
  if (!workspace) return <StateView state={{ kind: "notfound", message: "Project workspace not found." }} />;
  return <Navigate to={`/w/${encodeURIComponent(workspace.slug)}/projects/${encodeURIComponent(projectId)}`} replace />;
}
