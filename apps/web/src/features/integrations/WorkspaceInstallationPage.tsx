/**
 * Installation detail + repository browser (repo-first onboarding). Shows
 * one connected installation's health and its discovered repositories, and lets a
 * workspace admin create a linked project from any unlinked repository (or jump to
 * the existing project for a linked one). Search is debounced; results page in.
 */
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { GitBranch, RefreshCw, Search, Unplug } from "lucide-react";
import type { ProviderRepositoryDto } from "@flowwright/api-contract";
import { api } from "../../shared/lib/api";
import {
  useWorkspaceInstallationQuery,
  useWorkspaceRepositoryLinksQuery,
  useSyncInstallationMutation,
  useDisconnectInstallationMutation,
  useProviderInstallUrlMutation,
  useRescanInstallationMutation,
  useSetInstallationScanMutation,
  useSyncMembersMutation,
} from "../../shared/lib/query";
import { useDebouncedValue } from "../../shared/lib/use-debounced-value";
import { useWorkspaceContext } from "../../shared/lib/workspace-context";
import { Breadcrumbs } from "../../layout/Breadcrumbs";
import { PageHeader } from "../../shared/ui/PageHeader";
import { StateView, resolveState } from "../../shared/ui/StateView";
import { Button } from "../../shared/ui/Button";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { CreateProjectFromRepo } from "./CreateProjectFromRepo";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../i18n/format";

const STATE_TONE: Record<string, string> = {
  active: "ok",
  pending: "warn",
  degraded: "warn",
  suspended: "fail",
  revoked: "fail",
};

/** Local pager over an installation's repositories: reset + reload on query change,
 * append on load-more via the server cursor. */
function useRepoBrowser(
  workspaceId: string,
  installationId: string,
  enabled: boolean
) {
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query, 300);
  const [pages, setPages] = useState<ProviderRepositoryDto[][]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .installationRepositories(
        workspaceId,
        installationId,
        debounced.trim() !== "" ? { query: debounced.trim() } : {}
      )
      .then((page) => {
        if (!cancelled) {
          setPages([page.items]);
          setCursor(page.nextCursor);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(e);
          setPages([]);
          setCursor(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, installationId, debounced, enabled]);

  const loadMore = useCallback(async () => {
    if (cursor === null) return;
    setLoading(true);
    try {
      const page = await api.installationRepositories(
        workspaceId,
        installationId,
        {
          ...(debounced.trim() !== "" ? { query: debounced.trim() } : {}),
          cursor,
        }
      );
      setPages((p) => [...p, page.items]);
      setCursor(page.nextCursor);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }, [cursor, workspaceId, installationId, debounced]);

  return {
    query,
    setQuery,
    repos: pages.flat(),
    loading,
    error,
    hasMore: cursor !== null,
    loadMore,
  };
}

export function WorkspaceInstallationPage(): JSX.Element {
  const { t } = useTranslation("integrations");
  const ws = useWorkspaceContext();
  const { installationId = "" } = useParams();
  const base = `/w/${encodeURIComponent(ws.slug)}`;
  const canManage = ws.capabilities.manageIntegrations;

  const instQuery = useWorkspaceInstallationQuery(
    ws.id,
    installationId,
    canManage
  );
  const linksQuery = useWorkspaceRepositoryLinksQuery(ws.id, canManage);
  const browser = useRepoBrowser(
    ws.id,
    installationId,
    canManage && instQuery.data !== undefined
  );
  const sync = useSyncInstallationMutation(ws.id);
  const disconnect = useDisconnectInstallationMutation(ws.id);
  const installUrl = useProviderInstallUrlMutation(ws.id);
  const rescan = useRescanInstallationMutation(ws.id);
  const setScan = useSetInstallationScanMutation(ws.id);
  const syncMembers = useSyncMembersMutation(ws.id);
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [creating, setCreating] = useState<ProviderRepositoryDto | null>(null);

  if (!canManage) {
    return (
      <div>
        <Breadcrumbs
          items={[
            { label: ws.name, to: base },
            {
              label: t("installation.integrations"),
              to: `${base}/integrations`,
            },
          ]}
        />
        <StateView
          state={{ kind: "forbidden", message: t("installation.forbidden") }}
        />
      </div>
    );
  }

  const inst = instQuery.data;
  const linkByRepo = new Map(
    (linksQuery.data ?? []).map((l) => [l.providerRepositoryId, l.projectId])
  );
  const headerState = resolveState({
    isLoading: instQuery.isLoading,
    error: instQuery.error,
    messages: { error: t("installation.loadError") },
  });

  return (
    <div>
      <Breadcrumbs
        items={[
          { label: ws.name, to: base },
          { label: t("installation.integrations"), to: `${base}/integrations` },
          { label: inst?.accountLogin ?? t("installation.titleFallback") },
        ]}
      />
      {headerState.kind !== "ready" || inst === undefined ? (
        <StateView
          state={
            headerState.kind === "ready"
              ? { kind: "loading", message: t("installation.loading") }
              : headerState
          }
        />
      ) : (
        <div className="pd-stack">
          <PageHeader
            title={
              inst.avatarUrl !== null ? (
                <span className="int-title">
                  <img className="int-avatar" src={inst.avatarUrl} alt="" referrerPolicy="no-referrer" />
                  {inst.accountLogin}
                </span>
              ) : (
                inst.accountLogin
              )
            }
            subtitle={
              inst.lastSyncAt !== null
                ? t("installation.summarySynced", {
                    provider: inst.provider,
                    count: inst.repositoryCount,
                    time: formatDateTime(inst.lastSyncAt),
                  })
                : t("installation.summary", {
                    provider: inst.provider,
                    count: inst.repositoryCount,
                  })
            }
            actions={
              <>
                <span
                  className={`badge badge--${STATE_TONE[inst.state] ?? "dim"}`}
                >
                  {inst.state}
                </span>
                {inst.autoScanEnabled && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={rescan.isPending}
                    onClick={() => rescan.mutate(inst.id)}
                  >
                    <RefreshCw className="icon" aria-hidden="true" />{" "}
                    {t("installation.rescan")}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={sync.isPending}
                  onClick={() => sync.mutate(inst.id)}
                >
                  <RefreshCw className="icon" aria-hidden="true" />{" "}
                  {t("installation.sync")}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={disconnect.isPending}
                  onClick={async () => {
                    if (
                      await confirm({
                        title: t("installation.disconnectTitle"),
                        body: t("installation.disconnectBody", {
                          account: inst.accountLogin,
                        }),
                        danger: true,
                        confirmLabel: t("installation.disconnectInstallation"),
                      })
                    ) {
                      disconnect.mutate(inst.id, {
                        onSuccess: () => navigate(`${base}/integrations`),
                      });
                    }
                  }}
                >
                  <Unplug className="icon" aria-hidden="true" />{" "}
                  {t("installation.disconnect")}
                </Button>
              </>
            }
          />

          <div className="scm-onboard-status">
            <label className="scm-check">
              <input
                type="checkbox"
                checked={inst.autoScanEnabled}
                disabled={setScan.isPending}
                onChange={(e) =>
                  setScan.mutate({
                    installationId: inst.id,
                    autoScanEnabled: e.target.checked,
                    ...(inst.pipelinePath !== null
                      ? { pipelinePath: inst.pipelinePath }
                      : {}),
                  })
                }
              />
              <span>
                {inst.autoScanEnabled
                  ? t("installation.autoOnboardPath", {
                      path: inst.pipelinePath ?? "pipeline.ts",
                    })
                  : t("installation.autoOnboard")}
              </span>
            </label>
            <label className="scm-check">
              <input
                type="checkbox"
                checked={inst.discoverPullRequests}
                disabled={setScan.isPending}
                onChange={(e) => setScan.mutate({ installationId: inst.id, autoScanEnabled: inst.autoScanEnabled, discoverPullRequests: e.target.checked, ...(inst.pipelinePath !== null ? { pipelinePath: inst.pipelinePath } : {}) })}
              />
              <span>{t("installation.discoverPullRequests")}</span>
            </label>
            <label className="scm-check">
              <input
                type="checkbox"
                checked={inst.syncMembers}
                disabled={setScan.isPending}
                onChange={(e) => setScan.mutate({ installationId: inst.id, autoScanEnabled: inst.autoScanEnabled, syncMembers: e.target.checked, ...(inst.pipelinePath !== null ? { pipelinePath: inst.pipelinePath } : {}) })}
              />
              <span>{t("installation.syncMembers")}</span>
            </label>
            {inst.syncMembers && (
              <Button
                variant="secondary"
                size="sm"
                loading={syncMembers.isPending}
                disabled={syncMembers.isPending}
                onClick={() => syncMembers.mutate(inst.id)}
              >
                {t("installation.syncMembersNow")}
              </Button>
            )}
            {inst.lastScanAt !== null && (
              <span className="meta">
                {t("installation.lastScan", {
                  time: formatDateTime(inst.lastScanAt),
                })}
              </span>
            )}
          </div>

          {(inst.state === "degraded" ||
            inst.state === "suspended" ||
            inst.state === "revoked") && (
            <div className="int-warn" role="alert">
              <span>{t("installation.unhealthy", { state: inst.state })}</span>
              {(inst.provider === "github" || inst.provider === "gitlab") && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={installUrl.isPending}
                  onClick={() =>
                    installUrl.mutate(
                      { configId: inst.configId },
                      { onSuccess: ({ url }) => window.location.assign(url) }
                    )
                  }
                >
                  {t("installation.reconnect")}
                </Button>
              )}
            </div>
          )}

          <div className="scm-repo-search">
            <Search className="icon" aria-hidden="true" />
            <input
              value={browser.query}
              onChange={(e) => browser.setQuery(e.target.value)}
              placeholder={t("installation.searchPlaceholder")}
              aria-label={t("installation.searchLabel")}
            />
          </div>

          {browser.error !== null ? (
            <StateView
              state={{
                kind: "error",
                message: t("installation.repositoriesError"),
              }}
            />
          ) : browser.repos.length === 0 && !browser.loading ? (
            <StateView
              state={{
                kind: "empty",
                message:
                  browser.query.trim() !== ""
                    ? t("installation.noSearchMatch")
                    : t("installation.noRepositories"),
              }}
            />
          ) : (
            <ul className="scm-repo-list">
              {browser.repos.map((repo) => {
                const linkedProject = linkByRepo.get(repo.providerRepositoryId);
                return (
                  <li key={repo.providerRepositoryId} className="scm-repo-row">
                    <span className="int-icon" aria-hidden="true">
                      <GitBranch className="icon" />
                    </span>
                    <div className="int-main">
                      <div className="int-title">{repo.fullName}</div>
                      <div className="int-meta">
                        {repo.visibility !== null && (
                          <span>{repo.visibility}</span>
                        )}
                        {repo.defaultBranch !== null && (
                          <span>{repo.defaultBranch}</span>
                        )}
                        {repo.archived && (
                          <span className="badge badge--dim">
                            {t("installation.archived")}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="int-actions">
                      {linkedProject !== undefined ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          to={`${base}/projects/${encodeURIComponent(
                            linkedProject
                          )}`}
                        >
                          {t("installation.openProject")}
                        </Button>
                      ) : (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => setCreating(repo)}
                        >
                          {t("installation.createProject")}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {browser.hasMore && (
            <div className="scm-load-more">
              <Button
                variant="secondary"
                size="sm"
                disabled={browser.loading}
                onClick={() => void browser.loadMore()}
              >
                {t("installation.loadMore")}
              </Button>
            </div>
          )}
        </div>
      )}

      {creating !== null && inst !== undefined && (
        <CreateProjectFromRepo
          workspaceId={ws.id}
          workspaceSlug={ws.slug}
          installationId={inst.id}
          repo={creating}
          onClose={() => setCreating(null)}
        />
      )}
    </div>
  );
}

/** A small forward-link to the installation detail (used from the integrations list). */
export function InstallationLink({
  slug,
  installationId,
  children,
}: {
  slug: string;
  installationId: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <Link
      to={`/w/${encodeURIComponent(slug)}/integrations/${encodeURIComponent(
        installationId
      )}`}
    >
      {children}
    </Link>
  );
}
