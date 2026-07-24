/** Workspace credentials: workspace-scoped, typed credentials. Capability-gated. */
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { Breadcrumbs } from "../../layout/Breadcrumbs";
import { StateView } from "../../shared/ui/StateView";
import { WorkspaceCredentials } from "../credentials/WorkspaceCredentials";

export function WorkspaceCredentialsPage(): JSX.Element {
  const ws = useWorkspaceContext();
  const base = `/w/${encodeURIComponent(ws.slug)}`;
  return (
    <div>
      <Breadcrumbs items={[{ label: ws.name, to: base }, { label: "Credentials" }]} />
      {ws.capabilities.manageCredentials
        ? <WorkspaceCredentials workspace={{ id: ws.id, name: ws.name }} />
        : <StateView state={{ kind: "forbidden", message: "Only workspace admins can manage credentials." }} />}
    </div>
  );
}
