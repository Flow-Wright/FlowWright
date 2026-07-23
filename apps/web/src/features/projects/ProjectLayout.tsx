/**
 * Project detail shell: a header with the project identity and
 * primary actions, a capability-gated subnav, and an <Outlet> for the tab pages
 * (Overview / Runs / Configuration / Credentials / Triggers). The loaded project
 * is shared with the tabs via outlet context so each tab doesn't refetch the
 * header data.
 */
import { useEffect, useState } from "react";
import { Archive, CheckCircle2, Clock, GitBranch, Pencil, Play, Settings, Trash2, X } from "lucide-react";
import { NavLink, Navigate, Outlet, useNavigate, useOutletContext, useParams, useSearchParams } from "react-router-dom";
import type { ProjectDto, WorkspaceCapabilitiesDto } from "@flowwright/api-contract";
import { useArchiveWorkspaceProjectMutation, useDeleteWorkspaceProjectMutation, useProjectRepoBranchesQuery, useTriggerWorkspaceProjectMutation, useUpdateWorkspaceProjectMutation, useValidateWorkspaceProjectMutation, useWorkspaceProjectQuery } from "../../shared/lib/query";
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Modal } from "../../shared/ui/Modal";
import { Select } from "../../shared/ui/Select";
import { Button } from "../../shared/ui/Button";
import { Dot } from "../../shared/ui/Pill";
import { midTrunc } from "../../shared/lib/util";
import { Breadcrumbs } from "../../layout/Breadcrumbs";
import { ProjectForm } from "./ProjectForm";
import { WatchButton } from "../notifications/WatchButton";
import { useTranslation } from "react-i18next";

export interface ProjectOutlet {
  project: ProjectDto;
  workspaceId: string;
  workspaceSlug: string;
  capabilities: WorkspaceCapabilitiesDto;
}

/** Tab pages read the shared project + workspace context from the layout. */
export function useProjectOutlet(): ProjectOutlet {
  return useOutletContext<ProjectOutlet>();
}

export function ProjectLayout(): JSX.Element {
  const { t } = useTranslation(["projects", "common"]);
  const { projectId } = useParams();
  const workspace = useWorkspaceContext();
  const navigate = useNavigate();
  const confirm = useConfirm();
  if (!projectId) return <Navigate to={`/w/${encodeURIComponent(workspace.slug)}/projects`} replace />;

  const base = `/w/${encodeURIComponent(workspace.slug)}/projects/${encodeURIComponent(projectId)}`;
  const wsBase = `/w/${encodeURIComponent(workspace.slug)}`;
  const cap = workspace.capabilities;
  const [editing, setEditing] = useState(false);
  const [running, setRunning] = useState(false);
  const [runBranch, setRunBranch] = useState("");
  const [params] = useSearchParams();
  const repoBranchesQuery = useProjectRepoBranchesQuery(workspace.id, projectId, running);
  const detailQuery = useWorkspaceProjectQuery(workspace.id, projectId);
  const archiveProject = useArchiveWorkspaceProjectMutation(workspace.id, projectId);
  const deleteProject = useDeleteWorkspaceProjectMutation(workspace.id, projectId, () => navigate(`${wsBase}/projects`));
  const triggerProject = useTriggerWorkspaceProjectMutation(workspace.id);
  const validateProject = useValidateWorkspaceProjectMutation(workspace.id);
  const updateProject = useUpdateWorkspaceProjectMutation(workspace.id, projectId, () => setEditing(false));

  // Once the repo's branches load, preselect its default if the user hasn't got a branch
  // in view (no `?branch`, project branch null) so the Select isn't left empty.
  const repoDefaultBranch = repoBranchesQuery.data?.defaultBranch ?? null;
  useEffect(() => {
    if (running && runBranch === "" && repoDefaultBranch !== null) setRunBranch(repoDefaultBranch);
  }, [running, runBranch, repoDefaultBranch]);

  const detail = detailQuery.data ?? null;
  if (detail === null) {
    return <StateView state={resolveState({ isLoading: detailQuery.isLoading, error: detailQuery.error, messages: { loading: t("layout.loading"), notFound: t("layout.notFound"), error: t("layout.loadError") } })} />;
  }
  const { project } = detail;

  async function remove(): Promise<void> {
    const ok = await confirm({ title: t("layout.deleteTitle"), body: t("layout.deleteBody", { name: project.name }), confirmLabel: t("actions.delete", { ns: "common" }), danger: true });
    if (!ok) return;
    try { await deleteProject.mutateAsync(); } catch { /* needs admin */ }
  }

  async function toggleArchive(): Promise<void> {
    // Archiving makes the project read-only, so confirm it; unarchiving restores
    // and is safe, so it applies immediately.
    if (!project.archived) {
      const ok = await confirm({
        title: t("layout.archiveTitle"),
        body: t("layout.archiveBody", { name: project.name }),
        confirmLabel: t("layout.archive"),
        cancelLabel: t("layout.keepActive"),
        info: true,
      });
      if (!ok) return;
    }
    try { await archiveProject.mutateAsync(!project.archived); } catch { /* needs admin */ }
  }

  // Prefer the pretty, numbered per-project URL; fall back to the id URL when the
  // number is absent (older server) or the project has no slug.
  function runUrl(runId: string, runNumber?: number | null): string {
    return runNumber != null && project.slug
      ? `${wsBase}/projects/${encodeURIComponent(project.slug)}/runs/${runNumber}`
      : `${wsBase}/runs/${encodeURIComponent(runId)}`;
  }

  async function validate(): Promise<void> {
    // A dry-run "validate" is just a run that stops after the recording pass;
    // jump to its console so the outcome shows up like any other run.
    try {
      const { runId, runNumber } = await validateProject.mutateAsync(projectId!);
      navigate(runUrl(runId, runNumber));
    } catch { /* needs run permission */ }
  }

  function openRunDialog(): void {
    // Default to the branch the user is currently viewing (the Runs-tab filter), else the
    // project's configured branch (blank = the repo default). A PR filter has no branch.
    setRunBranch(params.get("branch") ?? project.branch ?? "");
    setRunning(true);
  }

  async function runNow(): Promise<void> {
    try {
      const queued = await triggerProject.mutateAsync({ projectId: projectId!, ...(runBranch.trim() ? { branch: runBranch.trim() } : {}) });
      setRunning(false);
      if ("runId" in queued) navigate(runUrl(queued.runId, "runNumber" in queued ? queued.runNumber : null));
    } catch { /* needs run permission / invalid branch */ }
  }

  const tab = (to: string, label: string, end = false): JSX.Element => (
    <NavLink to={to} end={end} className={({ isActive }) => `subtab ${isActive ? "active" : ""}`}>{label}</NavLink>
  );

  // Repo branches for the run picker; ensure the selected value is always an option (e.g. a
  // `?branch` not yet returned, or a branch the provider list omitted) so the Select shows it.
  const repoBranches = repoBranchesQuery.data?.branches ?? [];
  const runBranchValues = runBranch !== "" && !repoBranches.includes(runBranch) ? [runBranch, ...repoBranches] : repoBranches;
  const runBranchOptions = runBranchValues.map((b) => ({ value: b, label: b }));

  return (
    <div className="pdetail">
      <Breadcrumbs items={[{ label: workspace.name, to: wsBase }, { label: t("title"), to: `${wsBase}/projects` }, { label: project.name }]} />

      <div className="pd-head">
        <Dot status={(detail.runs ?? [])[0]?.status ?? ""} />
        <h1 className="pd-title">{project.name}</h1>
        {project.archived && <span className="pd-arch">{t("archived")}</span>}
        <span className="pd-head-spacer" />
        <WatchButton resourceType="project" resourceId={project.id} />
        {cap.triggerRun && (
          <Button variant="primary" disabled={triggerProject.isPending} onClick={openRunDialog}>
            <Play className="icon" aria-hidden="true" /> {t("layout.runNow")}
          </Button>
        )}
        {cap.triggerRun && (
          <Button variant="secondary" disabled={validateProject.isPending} onClick={() => void validate()}>
            <CheckCircle2 className="icon" aria-hidden="true" /> {t("layout.validate")}
          </Button>
        )}
        {cap.updateProject && (
          <Button variant="secondary" onClick={() => setEditing(true)}><Pencil className="icon" aria-hidden="true" /> {t("layout.edit")}</Button>
        )}
        {cap.updateProject && (
          <Button variant="secondary" onClick={() => void toggleArchive()}>
            <Archive className="icon" aria-hidden="true" /> {project.archived ? t("layout.unarchive") : t("layout.archive")}
          </Button>
        )}
        {cap.deleteProject && (
          <Button variant="danger" iconOnly aria-label={t("layout.delete")} title={t("layout.delete")} onClick={() => void remove()}>
            <Trash2 className="icon" aria-hidden="true" />
          </Button>
        )}
      </div>

      <div className="pd-meta">
        <span title={project.repo}>{midTrunc(project.repo.replace(/^https?:\/\//, "").replace(/\.git$/, ""), 56)}</span>
        <span className="pd-meta-sep">·</span>
        <span>{project.file}</span>
        {project.schedule && (
          <>
            <span className="pd-meta-sep">·</span>
            <span className="pd-meta-item"><Clock className="icon-inline" aria-hidden="true" /> {project.schedule}</span>
          </>
        )}
      </div>

      <nav className="subtabs" aria-label={t("layout.sections")}>
        {tab(base, t("layout.overview"), true)}
        {tab(`${base}/runs`, t("layout.runs"))}
        {tab(`${base}/branches`, t("layout.branches"))}
        {cap.manageCredentials && tab(`${base}/credentials`, t("layout.credentials"))}
        {tab(`${base}/triggers`, t("layout.triggers"))}
        {tab(`${base}/history`, t("layout.history"))}
      </nav>

      <Outlet context={{ project, workspaceId: workspace.id, workspaceSlug: workspace.slug, capabilities: cap } satisfies ProjectOutlet} />

      {editing && (
        <Modal labelledBy="pd-edit-title" onClose={() => setEditing(false)} initialFocus="#pf-name">
          <div className="fmodal">
            <div className="fmodal-head">
              <span className="fmodal-glyph" aria-hidden="true"><Settings className="icon" /></span>
              <h3 className="fmodal-title" id="pd-edit-title">{t("layout.editConfiguration")}</h3>
              <button type="button" className="fmodal-x" aria-label={t("actions.close", { ns: "common" })} onClick={() => setEditing(false)}>
                <X className="icon" aria-hidden="true" />
              </button>
            </div>
            <ProjectForm
              modal
              submitLabel={t("actions.save", { ns: "common" })}
              initial={{ name: project.name, repo: project.repo, branch: project.branch, file: project.file, setup: project.setup, schedule: project.schedule, requiredLabels: project.requiredLabels.join(", "), requiredCapabilities: project.requiredCapabilities.join(", "), preferredLabels: project.preferredLabels.join(", "), priority: project.priority === 0 ? "" : String(project.priority), maxConcurrency: project.maxConcurrency === null ? "" : String(project.maxConcurrency) }}
              onSubmit={(b) => updateProject.mutateAsync(b)}
              onCancel={() => setEditing(false)}
            />
          </div>
        </Modal>
      )}

      {running && (
        <Modal labelledBy="pd-run-title" onClose={() => setRunning(false)}>
          <form className="fmodal" onSubmit={(e) => { e.preventDefault(); void runNow(); }}>
            <div className="fmodal-head">
              <span className="fmodal-glyph" aria-hidden="true"><GitBranch className="icon" /></span>
              <h3 className="fmodal-title" id="pd-run-title">{t("runDialog.title")}</h3>
              <button type="button" className="fmodal-x" aria-label={t("actions.close", { ns: "common" })} onClick={() => setRunning(false)}>
                <X className="icon" aria-hidden="true" />
              </button>
            </div>
            <div className="fmodal-body">
              <div className="pd-field">
                <label id="pd-run-branch-label">{t("runDialog.branchLabel")}</label>
                <Select
                  searchable
                  ariaLabel={t("runDialog.branchLabel")}
                  placeholder={t("runDialog.branchPlaceholder")}
                  loading={repoBranchesQuery.isLoading}
                  options={runBranchOptions}
                  value={runBranch}
                  onChange={setRunBranch}
                />
              </div>
              <p className="fmodal-note"><GitBranch className="icon" aria-hidden="true" /> {t("runDialog.hint")}</p>
            </div>
            <div className="fmodal-foot">
              <Button variant="secondary" onClick={() => setRunning(false)}>{t("actions.cancel", { ns: "common" })}</Button>
              <Button variant="primary" type="submit" disabled={triggerProject.isPending}><Play className="icon" aria-hidden="true" /> {t("runDialog.run")}</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
