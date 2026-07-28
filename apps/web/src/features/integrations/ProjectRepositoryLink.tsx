/**
 * Project ↔ provider repository linking + trigger policy.
 *
 * Rendered on the project Triggers/Source surface. A workspace admin picks an
 * installation, searches its repositories, and links one by immutable id; the
 * trigger policy (push/PR/tag) is edited here too. Triggers fire on verified
 * webhook deliveries from that installation.
 */
import { useState } from "react";
import { InstallationAvatar } from "./InstallationAvatar";
import type {
  ProjectRepositoryLinkDto,
  TriggerPolicyRequest,
} from "@flowwright/api-contract";
import {
  useWorkspaceInstallationsQuery,
  useInstallationRepositoriesQuery,
  useProjectRepositoryLinkQuery,
  useLinkProjectRepositoryMutation,
  useUnlinkProjectRepositoryMutation,
  useSetProjectTriggersMutation,
} from "../../shared/lib/query";
import { Button } from "../../shared/ui/Button";
import { StateView, resolveState } from "../../shared/ui/StateView";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { useTranslation } from "react-i18next";

const PR_ACTIONS = ["opened", "synchronize", "reopened", "closed"] as const;
// i18n-ignore -- branch and tag glob examples are fixed technical syntax.
const BRANCH_PATTERN_EXAMPLE = "main, release/*";
const TAG_PATTERN_EXAMPLE = "v*";
const PIPELINE_PATH_EXAMPLE = "pipeline.ts";

function csv(values: string[] | undefined): string {
  return (values ?? []).join(", ");
}
function parseCsv(text: string): string[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

function TriggerEditor({
  workspaceId,
  projectId,
  link,
}: {
  workspaceId: string;
  projectId: string;
  link: ProjectRepositoryLinkDto;
}): JSX.Element {
  const { t } = useTranslation("integrations");
  const save = useSetProjectTriggersMutation(workspaceId, projectId);
  const [branches, setBranches] = useState(csv(link.triggers?.push?.branches));
  const [tags, setTags] = useState(csv(link.triggers?.tag?.patterns));
  const [actions, setActions] = useState<Set<string>>(
    new Set(link.triggers?.pullRequest?.actions ?? [])
  );

  function submit(e: React.FormEvent): void {
    e.preventDefault();
    const body: TriggerPolicyRequest = {};
    const b = parseCsv(branches);
    if (b.length > 0) body.push = { branches: b };
    const t = parseCsv(tags);
    if (t.length > 0) body.tag = { patterns: t };
    const a = [...actions].filter((x): x is (typeof PR_ACTIONS)[number] =>
      (PR_ACTIONS as readonly string[]).includes(x)
    );
    if (a.length > 0) body.pullRequest = { actions: a };
    save.mutate(body);
  }

  return (
    <form className="int-triggers" onSubmit={submit}>
      <div className="int-card-head">
        {t("repositoryLink.triggers")}{" "}
        <span className="field-hint">— {t("repositoryLink.triggersHint")}</span>
      </div>
      <section className="int-trigger-section">
        <label className="field">
          <span>{t("repositoryLink.pushBranches")}</span>
          <input
            value={branches}
            onChange={(e) => setBranches(e.target.value)}
            placeholder={BRANCH_PATTERN_EXAMPLE}
          />
          <span className="field-hint">{t("repositoryLink.pushBranchesHint")}</span>
        </label>
      </section>
      <section className="int-trigger-section">
        <label className="field">
          <span>{t("repositoryLink.tagPatterns")}</span>
          <input
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            placeholder={TAG_PATTERN_EXAMPLE}
          />
          <span className="field-hint">{t("repositoryLink.tagPatternsHint")}</span>
        </label>
      </section>
      <section className="int-trigger-section">
        <fieldset className="field">
          <span>{t("repositoryLink.pullRequestActions")}</span>
          <div className="int-checks">
            {PR_ACTIONS.map((a) => (
              <label key={a} className="int-check">
                <input
                  type="checkbox"
                  checked={actions.has(a)}
                  onChange={(e) =>
                    setActions((prev) => {
                      const n = new Set(prev);
                      if (e.target.checked) n.add(a);
                      else n.delete(a);
                      return n;
                    })
                  }
                />
                {a}
              </label>
            ))}
          </div>
          <span className="field-hint">{t("repositoryLink.pullRequestActionsHint")}</span>
        </fieldset>
      </section>
      <div className="int-foot">
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={save.isPending}
        >
          {t("repositoryLink.saveTriggers")}
        </Button>
      </div>
    </form>
  );
}

function LinkForm({
  workspaceId,
  projectId,
  defaultPipelinePath,
}: {
  workspaceId: string;
  projectId: string;
  defaultPipelinePath: string;
}): JSX.Element {
  const { t } = useTranslation("integrations");
  const installations =
    useWorkspaceInstallationsQuery(workspaceId, true).data ?? [];
  const [installationId, setInstallationId] = useState("");
  const [search, setSearch] = useState("");
  const [providerRepositoryId, setProviderRepositoryId] = useState("");
  const [pipelinePath, setPipelinePath] = useState(defaultPipelinePath);
  const activeInstallation = installationId || installations[0]?.id || "";
  const reposQuery = useInstallationRepositoriesQuery(
    workspaceId,
    activeInstallation,
    search,
    activeInstallation !== ""
  );
  const repos = reposQuery.data?.items ?? [];
  const link = useLinkProjectRepositoryMutation(workspaceId, projectId);

  if (installations.length === 0) {
    return <p className="field-hint">{t("repositoryLink.noInstallations")}</p>;
  }

  return (
    <form
      className="int-linkform"
      onSubmit={(e) => {
        e.preventDefault();
        link.mutate({
          installationId: activeInstallation,
          providerRepositoryId,
          ...(pipelinePath.trim() !== ""
            ? { pipelinePath: pipelinePath.trim() }
            : {}),
        });
      }}
    >
      <label className="field">
        <span>{t("repositoryLink.installation")}</span>
        <select
          value={activeInstallation}
          onChange={(e) => {
            setInstallationId(e.target.value);
            setProviderRepositoryId("");
          }}
        >
          {installations.map((i) => (
            <option key={i.id} value={i.id}>
              {i.accountLogin} ({i.provider})
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>{t("repositoryLink.searchRepositories")}</span>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t("repositoryLink.searchPlaceholder")}
        />
      </label>
      <label className="field">
        <span>{t("repositoryLink.repository")}</span>
        <select
          value={providerRepositoryId}
          onChange={(e) => setProviderRepositoryId(e.target.value)}
        >
          <option value="">{t("repositoryLink.selectRepository")}</option>
          {repos.map((r) => (
            <option key={r.providerRepositoryId} value={r.providerRepositoryId}>
              {r.fullName}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>{t("repositoryLink.pipelineFile")}</span>
        <input
          value={pipelinePath}
          onChange={(e) => setPipelinePath(e.target.value)}
          placeholder={PIPELINE_PATH_EXAMPLE}
        />
      </label>
      <div className="int-foot">
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={link.isPending || providerRepositoryId === ""}
        >
          {t("repositoryLink.linkRepository")}
        </Button>
      </div>
    </form>
  );
}

export function ProjectRepositoryLink({
  workspaceId,
  projectId,
  defaultPipelinePath,
  canManage,
}: {
  workspaceId: string;
  projectId: string;
  defaultPipelinePath: string;
  canManage: boolean;
}): JSX.Element {
  const { t } = useTranslation("integrations");
  const query = useProjectRepositoryLinkQuery(workspaceId, projectId, true);
  const link = query.data ?? null;
  const unlink = useUnlinkProjectRepositoryMutation(workspaceId, projectId);
  const confirm = useConfirm();

  const state = resolveState({
    isLoading: query.isLoading,
    error: query.error,
    messages: { error: t("repositoryLink.loadError") },
  });
  if (state.kind !== "ready") return <StateView state={state} inline />;

  return (
    <div className="pd-card">
      <div className="pd-card-head">{t("repositoryLink.title")}</div>
      <div className="pd-card-body">
        {link !== null ? (
          <>
            <div className="int-row">
              <InstallationAvatar avatarUrl={link.avatarUrl} />
              <div className="int-main">
                <div className="int-title">
                  {link.repositoryFullName ?? link.providerRepositoryId}
                  <span className="int-provider">{link.provider}</span>
                </div>
                <div className="int-meta">
                  {link.defaultBranch !== null && (
                    <span>
                      {t("repositoryLink.defaultBranch", {
                        branch: link.defaultBranch,
                      })}
                    </span>
                  )}
                  <span className="mono">{link.pipelinePath}</span>
                </div>
              </div>
              {canManage && (
                <div className="int-actions">
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={unlink.isPending}
                    onClick={async () => {
                      if (
                        await confirm({
                          title: t("repositoryLink.unlinkTitle"),
                          body: t("repositoryLink.unlinkBody"),
                          danger: true,
                          confirmLabel: t("repositoryLink.unlink"),
                        })
                      )
                        unlink.mutate();
                    }}
                  >
                    {t("repositoryLink.unlink")}
                  </Button>
                </div>
              )}
            </div>
            {canManage && (
              <TriggerEditor
                workspaceId={workspaceId}
                projectId={projectId}
                link={link}
              />
            )}
          </>
        ) : canManage ? (
          <LinkForm
            workspaceId={workspaceId}
            projectId={projectId}
            defaultPipelinePath={defaultPipelinePath}
          />
        ) : (
          <p className="field-hint">{t("repositoryLink.notLinked")}</p>
        )}
      </div>
    </div>
  );
}
