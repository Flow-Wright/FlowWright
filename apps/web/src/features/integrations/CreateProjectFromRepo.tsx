/**
 * Repo-first onboarding: create a FlowWright project from a discovered
 * repository and link it in one step. Prefilled from the repository; on submit it
 * creates the project, links it to the installation's repo, then routes to the new
 * project's Triggers tab to configure event triggers.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ProviderRepositoryDto } from "@flowwright/api-contract";
import { useCreateProjectFromRepoMutation } from "../../shared/lib/query";
import { useNotificationStore } from "../../shared/lib/notifications";
import { Modal } from "../../shared/ui/Modal";
import { Button } from "../../shared/ui/Button";
import { useTranslation } from "react-i18next";

// i18n-ignore -- default pipeline filename is fixed technical syntax.
const PIPELINE_PATH_EXAMPLE = "pipeline.ts";

export function CreateProjectFromRepo({
  workspaceId,
  workspaceSlug,
  installationId,
  repo,
  onClose,
}: {
  workspaceId: string;
  workspaceSlug: string;
  installationId: string;
  repo: ProviderRepositoryDto;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation(["integrations", "common"]);
  const create = useCreateProjectFromRepoMutation(workspaceId);
  const navigate = useNavigate();
  const notify = useNotificationStore((s) => s.notify);
  const [name, setName] = useState(repo.name);
  const [pipelinePath, setPipelinePath] = useState(PIPELINE_PATH_EXAMPLE);

  return (
    <Modal
      labelledBy="cpr-title"
      onClose={onClose}
      initialFocus="[data-cpr-name]"
    >
      <div className="fmodal">
        <div className="fmodal-head">
          <h2 id="cpr-title">
            {t("createProject.title", { repository: repo.fullName })}
          </h2>
        </div>
        <div className="fmodal-body">
          <label className="field">
            <span>{t("createProject.projectName")}</span>
            <input
              data-cpr-name
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("createProject.projectNamePlaceholder")}
            />
          </label>
          <label className="field">
            <span>{t("createProject.pipelineFile")}</span>
            <input
              value={pipelinePath}
              onChange={(e) => setPipelinePath(e.target.value)}
              placeholder={PIPELINE_PATH_EXAMPLE}
            />
          </label>
          <div className="set-field">
            <span className="set-label">{t("createProject.repository")}</span>
            <span className="set-value">
              <code>{repo.cloneUrl}</code>
            </span>
          </div>
          <div className="set-field">
            <span className="set-label">
              {t("createProject.defaultBranch")}
            </span>
            <span className="set-value">{repo.defaultBranch ?? "—"}</span>
          </div>
        </div>
        <div className="fmodal-foot">
          <Button type="button" variant="secondary" onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={
              create.isPending ||
              name.trim() === "" ||
              pipelinePath.trim() === ""
            }
            onClick={() =>
              create.mutate(
                {
                  name: name.trim(),
                  repo: repo.cloneUrl,
                  branch: repo.defaultBranch,
                  pipelinePath: pipelinePath.trim(),
                  installationId,
                  providerRepositoryId: repo.providerRepositoryId,
                  defaultBranch: repo.defaultBranch,
                },
                {
                  onSuccess: (project) => {
                    notify(
                      "success",
                      t("createProject.success", { name: project.name })
                    );
                    onClose();
                    navigate(
                      `/w/${encodeURIComponent(
                        workspaceSlug
                      )}/projects/${encodeURIComponent(project.slug ?? project.id)}/triggers`
                    );
                  },
                }
              )
            }
          >
            {t("createProject.submit")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
