/** Workspace integrations: source-control provider installations. Capability-gated. */
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { Breadcrumbs } from "../../layout/Breadcrumbs";
import { StateView } from "../../shared/ui/StateView";
import { WorkspaceIntegrations } from "./WorkspaceIntegrations";

export function WorkspaceIntegrationsPage(): JSX.Element {
  const ws = useWorkspaceContext();
  const base = `/w/${encodeURIComponent(ws.slug)}`;
  return (
    <div>
      <Breadcrumbs items={[{ label: ws.name, to: base }, { label: "Integrations" }]} />
      {ws.capabilities.manageIntegrations
        ? <WorkspaceIntegrations workspace={{ id: ws.id, name: ws.name, slug: ws.slug }} />
        : <StateView state={{ kind: "forbidden", message: "Only workspace admins can manage integrations." }} />}
    </div>
  );
}
