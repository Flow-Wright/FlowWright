/** Workspace settings: operational policy for one workspace. */
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { Breadcrumbs } from "../../layout/Breadcrumbs";
import { StateView } from "../../shared/ui/StateView";
import { SettingsSection } from "./sections";
import { NotificationDefaultsSection } from "../notifications/NotificationDefaultsSection";
import { NotificationChannelsSection } from "../notifications/NotificationChannelsSection";

export function WorkspaceSettingsPage(): JSX.Element {
  const ws = useWorkspaceContext();
  const base = `/w/${encodeURIComponent(ws.slug)}`;
  const canManage = ws.capabilities.manageSettings || ws.capabilities.archiveWorkspace;
  return (
    <div>
      <Breadcrumbs items={[{ label: ws.name, to: base }, { label: "Settings" }]} />
      {canManage
        ? <div className="ws-stack">
            <SettingsSection workspace={ws} />
            {ws.capabilities.manageSettings && <NotificationDefaultsSection workspaceId={ws.id} />}
            {ws.capabilities.manageSettings && <NotificationChannelsSection workspaceId={ws.id} />}
          </div>
        : <StateView state={{ kind: "forbidden", message: "Only workspace admins can change settings." }} />}
    </div>
  );
}
