/** Workspace-settings section: the workspace-wide notification defaults
 * (server-side userId '*' rows). Rendered only for workspace admins. */
import { useTranslation } from "react-i18next";
import { useSaveWorkspaceNotificationDefaultsMutation, useWorkspaceNotificationDefaultsQuery } from "../../shared/lib/query";
import { PreferenceMatrix } from "./PreferenceMatrix";

export function NotificationDefaultsSection({ workspaceId }: { workspaceId: string }): JSX.Element {
  const { t } = useTranslation("notifications");
  const defaults = useWorkspaceNotificationDefaultsQuery(workspaceId, true);
  const save = useSaveWorkspaceNotificationDefaultsMutation(workspaceId);
  return (
    <section className="fcard-section">
      <div className="fcard-head">{t("defaults.title")}</div>
      <div className="fcard-body">
        <p className="profile-hint" style={{ marginTop: 0 }}>{t("defaults.help")}</p>
        <PreferenceMatrix data={defaults.data} workspaceId={workspaceId} onSave={(body) => save.mutate(body)} saving={save.isPending} />
      </div>
    </section>
  );
}
