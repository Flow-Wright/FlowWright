import { Lock } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { ProjectForm } from "./ProjectForm";
import { Breadcrumbs } from "../../layout/Breadcrumbs";
import { wsSquareLetter } from "../../layout/WorkspaceSwitcher";
import { wsColor } from "../../shared/lib/identity";
import { useCreateWorkspaceProjectMutation } from "../../shared/lib/query";
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { useTranslation } from "react-i18next";

/**
 * New project as its own page. The destination
 * workspace is fixed context — arrived-from, shown, never a selectable field —
 * so the form carries no workspace picker.
 */
export function NewProjectPage(): JSX.Element {
  const { t } = useTranslation("projects");
  const workspace = useWorkspaceContext();
  const navigate = useNavigate();
  const create = useCreateWorkspaceProjectMutation(workspace.id);
  const base = `/w/${encodeURIComponent(workspace.slug)}`;

  if (!workspace.capabilities.createProject) {
    return (
      <div className="np-page">
        <Breadcrumbs items={[{ label: workspace.name, to: base }, { label: t("title"), to: `${base}/projects` }, { label: t("new") }]} />
        <h1 className="np-title">{t("new")}</h1>
        <p className="pd-intro">{t("newPage.permission", { workspace: workspace.name })}</p>
      </div>
    );
  }

  return (
    <div className="np-page">
      <Breadcrumbs items={[{ label: workspace.name, to: base }, { label: t("title"), to: `${base}/projects` }, { label: t("new") }]} />
      <h1 className="np-title">{t("new")}</h1>

      <div className="np-ws">
        <span className="np-ws-sq" style={{ background: wsColor(workspace.slug) }} aria-hidden="true">{wsSquareLetter(workspace.name)}</span>
        <span className="np-ws-body">
          <span className="np-ws-label">{t("newPage.creatingIn")}</span>
          <span className="np-ws-name">{workspace.name} <code>· {workspace.slug}</code></span>
        </span>
        <span className="np-ws-fixed"><Lock className="icon" aria-hidden="true" />{t("newPage.fixed")}</span>
      </div>

      <ProjectForm
        submitLabel={t("create")}
        onCancel={() => navigate(`${base}/projects`)}
        footerNote={t("newPage.willLive", { workspace: workspace.name })}
        onSubmit={async (body) => {
          const project = await create.mutateAsync(body);
          navigate(`${base}/projects/${encodeURIComponent(project.slug ?? project.id)}`);
        }}
      />
    </div>
  );
}
