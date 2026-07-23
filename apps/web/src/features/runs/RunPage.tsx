import { Navigate, useParams } from "react-router-dom";
import { RunDetail } from "./RunDetail";
import { useProjectRunQuery } from "../../shared/lib/query";
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { BeaverLoader } from "../../shared/ui/BeaverLoader";
import { StateView, resolveState } from "../../shared/ui/StateView";
import "../../styles/runs.css";

export function RunPage({ onSelectRun }: { onSelectRun: (id: string) => void }): JSX.Element {
  const { runId } = useParams();
  if (!runId) return <Navigate to="/runs" replace />;
  return <RunDetail runId={runId} onSelectRun={onSelectRun} />;
}

/** Project-scoped, numbered run URL (`/w/:ws/projects/:projectId/runs/:runNumber`).
 * Resolves the pretty (project, number) coordinates to the run's internal id,
 * then renders the same RunDetail as the id-keyed route. */
export function ProjectRunPage({ onSelectRun }: { onSelectRun: (id: string) => void }): JSX.Element {
  // The API resolves the workspace by real id (not the URL slug); the project is
  // resolved by slug-or-id, so the `:projectId` slug from the path is fine.
  const ws = useWorkspaceContext();
  const { projectId, runNumber } = useParams();
  const ready = Boolean(projectId && runNumber);
  const query = useProjectRunQuery(ws.id, projectId ?? "", runNumber ?? "", { enabled: ready });
  if (!ready) return <Navigate to="/" replace />;
  if (query.isLoading || query.error || !query.data) {
    const state = resolveState({ isLoading: query.isLoading, error: query.error, messages: {} });
    return <main className="detail full">{query.isLoading ? <BeaverLoader variant="panel" /> : <StateView state={state} inline />}</main>;
  }
  return <RunDetail runId={query.data.run.id} onSelectRun={onSelectRun} />;
}
