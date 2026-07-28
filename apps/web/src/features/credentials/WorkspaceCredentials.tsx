/**
 * Workspace-scoped credentials, full parity with the instance
 * Credentials page: typed create, rotate, detail, and delete — all scoped to one
 * workspace. The screen is the shared CredentialsView; only the queries and the
 * create mutation are workspace-scoped (rotate/detail are global by credential
 * id, so the rotate dialog's close refreshes this workspace list explicitly).
 */
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  queryKeys,
  useWorkspaceCredentialsQuery,
  useCreateWorkspaceCredentialMutation,
  useDeleteWorkspaceCredentialMutation,
} from "../../shared/lib/query";
import { CredentialsView } from "./CredentialsView";
import { CreateCredentialForm } from "./CreateCredentialForm";

export function WorkspaceCredentials({ workspace }: { workspace: { id: string; name: string } }): JSX.Element {
  const { t } = useTranslation(["credentials"]);
  const queryClient = useQueryClient();
  const credsQuery = useWorkspaceCredentialsQuery(workspace.id, true);
  const createCredential = useCreateWorkspaceCredentialMutation(workspace.id);
  const deleteCredential = useDeleteWorkspaceCredentialMutation(workspace.id);

  return (
    <CredentialsView
      credsQuery={credsQuery}
      subtitleKey="subtitle"
      deleteTitleKey="deleteScopedTitle"
      deleteBodyKey="deleteWorkspaceBody"
      renderScope={() => t("scope.workspace", { name: workspace.name })}
      detailProjectName={() => undefined}
      onDelete={(id) => deleteCredential.mutate(id)}
      onRotateClose={() => void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceCredentials(workspace.id) })}
      renderCreateForm={(close) => (
        <CreateCredentialForm
          projects={[]}
          fixedWorkspace={{ id: workspace.id, name: workspace.name }}
          pending={createCredential.isPending}
          onCancel={close}
          onSubmit={(body) => createCredential.mutate(body, { onSuccess: close })}
        />
      )}
    />
  );
}
