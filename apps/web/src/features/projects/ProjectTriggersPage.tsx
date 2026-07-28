/**
 * Everything that can start a run for this project. The cron schedule is edited
 * under Configuration and summarized here; the push / tag / pull-request policy
 * is edited in place, on the repository link below.
 */
import { Clock } from "lucide-react";
import { useProjectOutlet } from "./ProjectLayout";
import { ProjectRepositoryLink } from "../integrations/ProjectRepositoryLink";
import { useTranslation } from "react-i18next";

export function ProjectTriggersPage(): JSX.Element {
  const { t } = useTranslation("projects");
  const { project, workspaceId, capabilities } = useProjectOutlet();
  return (
    <div className="pd-stack">
      <div className="pd-card">
        <div className="pd-card-head">{t("triggers.title")}</div>
        <div className="pd-card-body">
          <div className="pd-row">
            <span className="k"><Clock className="icon-inline" aria-hidden="true" /> {t("triggers.schedule")}</span>
            <span className="v mono">
              {project.schedule ? t("triggers.editConfiguration", { schedule: project.schedule }) : t("triggers.manual")}
            </span>
          </div>
        </div>
      </div>
      <ProjectRepositoryLink workspaceId={workspaceId} projectId={project.id} defaultPipelinePath={project.file} canManage={capabilities.manageIntegrations} />
    </div>
  );
}
