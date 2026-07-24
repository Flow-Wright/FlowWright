/**
 * Credential management: list credentials by name/type/scope/provider/
 * last-used, create typed credentials, rotate the stored value, and delete —
 * all without ever revealing a value. Write actions are gated on
 * `credential:write`; a member with only `credential:read` sees a read-only list.
 * The list/create/rotate/detail screen lives in the shared CredentialsView; this
 * page wires the instance-wide query, the full scope picker, and write gating.
 */
import { useTranslation } from "react-i18next";
import type { CredentialDto } from "@flowwright/api-contract";
import {
  useCredentialsQuery,
  useCreateCredentialMutation,
  useDeleteCredentialMutation,
  useMeQuery,
  useProjectsQuery,
  useWorkspacesQuery,
} from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { CredentialsView } from "./CredentialsView";
import { CreateCredentialForm } from "./CreateCredentialForm";

export function Credentials(): JSX.Element {
  const { t } = useTranslation(["credentials"]);
  const canWrite = can(useMeQuery().data, "credential:write");
  const credsQuery = useCredentialsQuery();
  const projects = useProjectsQuery().data ?? [];
  const workspaces = useWorkspacesQuery().data ?? [];
  const projectName = (id: string): string | undefined => projects.find((p) => p.id === id)?.name;
  const workspaceName = (id: string): string | undefined => workspaces.find((w) => w.id === id)?.name;

  const createCredential = useCreateCredentialMutation();
  const deleteCredential = useDeleteCredentialMutation();

  const scopeText = (c: CredentialDto): string => {
    if (c.scopeKind === "project") return t("scope.project", { name: projectName(c.scopeRef ?? "") ?? c.scopeRef ?? "?" });
    if (c.scopeKind === "workspace") return t("scope.workspace", { name: workspaceName(c.scopeRef ?? "") ?? c.scopeRef ?? "?" });
    return t("scope.instance");
  };

  return (
    <CredentialsView
      credsQuery={credsQuery}
      subtitleKey="subtitle"
      deleteTitleKey="deleteTitle"
      deleteBodyKey="deleteBody"
      canWrite={canWrite}
      renderScope={(c) => <>{scopeText(c)} · {c.provider}</>}
      detailProjectName={projectName}
      onDelete={(id) => deleteCredential.mutate(id)}
      renderCreateForm={(close) => (
        <CreateCredentialForm
          projects={projects}
          workspaces={workspaces}
          pending={createCredential.isPending}
          onCancel={close}
          onSubmit={(body) => createCredential.mutate(body, { onSuccess: close })}
        />
      )}
    />
  );
}
