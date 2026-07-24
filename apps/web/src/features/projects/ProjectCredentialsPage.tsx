/**
 * Project credentials: typed project-scoped credentials, full parity
 * with the workspace/instance pages. Env-var project secrets were removed in
 * favor of explicit typed credentials (direction).
 */
import { useProjectOutlet } from "./ProjectLayout";
import { ProjectCredentials } from "../credentials/ProjectCredentials";
import { StateView } from "../../shared/ui/StateView";
import { useTranslation } from "react-i18next";

export function ProjectCredentialsPage(): JSX.Element {
  const { t } = useTranslation("projects");
  const { project, capabilities } = useProjectOutlet();
  if (!capabilities.manageCredentials) {
    return <StateView state={{ kind: "forbidden", message: t("credentialsForbidden") }} />;
  }
  return <ProjectCredentials project={{ id: project.id, name: project.name }} />;
}
