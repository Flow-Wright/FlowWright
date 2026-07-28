/**
 * Project-scoped credentials, full parity with the instance
 * and workspace Credentials pages: typed create, rotate, detail, and delete —
 * all scoped to one project. The screen is the shared CredentialsView; only the
 * list query is project-filtered and the create form fixes the scope. Create/
 * rotate/delete go through the generic by-id `/api/credentials` endpoints, whose
 * broad invalidation refreshes this project-filtered list too.
 */
import { useTranslation } from "react-i18next";
import { can } from "../../shared/lib/permissions";
import {
  useMeQuery,
  useCredentialsQuery,
  useCreateCredentialMutation,
  useDeleteCredentialMutation,
} from "../../shared/lib/query";
import { CredentialsView } from "./CredentialsView";
import { CreateCredentialForm } from "./CreateCredentialForm";

export function ProjectCredentials({ project }: { project: { id: string; name: string } }): JSX.Element {
  const { t } = useTranslation(["credentials"]);
  const credsQuery = useCredentialsQuery(project.id);
  // Create/rotate/delete here go through the instance-wide credential routes, so
  // the instance permission is the real gate — showing the buttons to a caller
  // without it only produced a 403 on click.
  const canWrite = can(useMeQuery().data, "credential:write");
  const createCredential = useCreateCredentialMutation();
  const deleteCredential = useDeleteCredentialMutation();

  return (
    <CredentialsView
      credsQuery={credsQuery}
      canWrite={canWrite}
      subtitleKey="projectSubtitle"
      deleteTitleKey="deleteScopedTitle"
      deleteBodyKey="deleteProjectBody"
      renderScope={() => t("scope.project", { name: project.name })}
      detailProjectName={() => project.name}
      onDelete={(id) => deleteCredential.mutate(id)}
      renderCreateForm={(close) => (
        <CreateCredentialForm
          projects={[]}
          fixedProject={{ id: project.id, name: project.name }}
          pending={createCredential.isPending}
          onCancel={close}
          onSubmit={(body) => createCredential.mutate(body, { onSuccess: close })}
        />
      )}
    />
  );
}
