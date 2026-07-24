/** Workspace members: manage workspace roles. Capability-gated. */
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { Breadcrumbs } from "../../layout/Breadcrumbs";
import { StateView } from "../../shared/ui/StateView";
import { MembersSection, ServiceAccountsSection } from "./sections";

export function WorkspaceMembersPage(): JSX.Element {
  const ws = useWorkspaceContext();
  const base = `/w/${encodeURIComponent(ws.slug)}`;
  return (
    <div>
      <Breadcrumbs items={[{ label: ws.name, to: base }, { label: "Members" }]} />
      {ws.capabilities.manageMembers
        ? <div className="ws-stack">
            <MembersSection workspaceId={ws.id} />
            <ServiceAccountsSection workspaceId={ws.id} />
          </div>
        : <StateView state={{ kind: "forbidden", message: "Only workspace admins can manage members." }} />}
    </div>
  );
}
