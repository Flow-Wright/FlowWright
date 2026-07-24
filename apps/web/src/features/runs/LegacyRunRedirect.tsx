/**
 * Old `/runs/:runId[/compare]` deep links resolve the run's owning workspace and
 * replace-navigate to the canonical workspace-qualified URL, preserving
 * the sub-path and query (e.g. `?against=`).
 */
import { Navigate, useLocation, useParams } from "react-router-dom";
import { useRunQuery, useWorkspacesQuery } from "../../shared/lib/query";
import { StateView } from "../../shared/ui/StateView";

export function LegacyRunRedirect(): JSX.Element {
  const { runId = "" } = useParams();
  const { pathname, search } = useLocation();
  const run = useRunQuery(runId);
  const workspaces = useWorkspacesQuery();
  if (run.isLoading || workspaces.isLoading) return <StateView state={{ kind: "loading", message: "Locating run…" }} />;
  if (run.isError || !run.data) return <StateView state={{ kind: "notfound", message: "Run not found — or you don't have access." }} />;
  const workspaceId = run.data.run.workspaceId;
  const workspace = workspaces.data?.find((w) => w.id === workspaceId);
  if (!workspace) return <StateView state={{ kind: "notfound", message: "This run has no accessible workspace." }} />;
  return <Navigate to={`/w/${encodeURIComponent(workspace.slug)}${pathname}${search}`} replace />;
}
