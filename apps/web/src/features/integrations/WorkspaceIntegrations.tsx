/**
 * Workspace source-control integrations.
 *
 * Lists the provider installations connected to a workspace and drives the repo-first
 * onboarding: a provider-aware Connect step (only configured providers, redirect-based),
 * each installation linking to its repository browser where projects are created. A
 * real provider app must first be registered by an instance admin under Admin ›
 * Source control.
 */
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Plug, RefreshCw, Unplug, X } from "lucide-react";
import type {
  ProviderDto,
  ProviderInstallationDto,
} from "@flowwright/api-contract";
import {
  useWorkspaceInstallationsQuery,
  useWorkspaceProvidersQuery,
  useConnectInstallationMutation,
  useProviderInstallUrlMutation,
  useSyncInstallationMutation,
  useDisconnectInstallationMutation,
  useMeQuery,
} from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { resolveState } from "../../shared/ui/StateView";
import { DataList } from "../../shared/ui/DataList";
import { PageHeader } from "../../shared/ui/PageHeader";
import { Button } from "../../shared/ui/Button";
import { Modal } from "../../shared/ui/Modal";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { useNotificationStore } from "../../shared/lib/notifications";
import { WorkspaceDeliveries } from "./WorkspaceDeliveries";
import { InstallationAvatar } from "./InstallationAvatar";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../i18n/format";

const STATE_TONE: Record<string, string> = {
  active: "ok",
  pending: "warn",
  degraded: "warn",
  suspended: "fail",
  revoked: "fail",
};
// i18n-ignore -- default pipeline filename is a fixed technical example.

/** A provider connects by redirect when it can discover repositories (GitHub App /
 * GitLab OAuth). Anything else (the local `fake` provider) uses the manual-id path. */
function supportsRedirect(p: ProviderDto): boolean {
  return p.capabilities.repositoryDiscovery;
}

function InstallationRow({
  workspaceId,
  slug,
  inst,
}: {
  workspaceId: string;
  slug: string;
  inst: ProviderInstallationDto;
}): JSX.Element {
  const { t } = useTranslation("integrations");
  const sync = useSyncInstallationMutation(workspaceId);
  const disconnect = useDisconnectInstallationMutation(workspaceId);
  const installUrl = useProviderInstallUrlMutation(workspaceId);
  const confirm = useConfirm();
  const tone = STATE_TONE[inst.state] ?? "dim";
  const unhealthy =
    inst.state === "degraded" ||
    inst.state === "suspended" ||
    inst.state === "revoked";
  const detail = `/w/${encodeURIComponent(
    slug
  )}/integrations/${encodeURIComponent(inst.id)}`;
  return (
    <div className="int-item">
      <div className="int-row">
        <InstallationAvatar avatarUrl={inst.avatarUrl} />
        <div className="int-main">
          <div className="int-title">
            <Link to={detail} className="linklike">
              {inst.accountLogin}
            </Link>
            <span className="int-provider">{inst.provider}</span>
          </div>
          <div className="int-meta">
            <span className={`badge badge--${tone}`}>{inst.state}</span>
            <span>
              {t("list.repositories", { count: inst.repositoryCount })}
            </span>
            {inst.lastSyncAt !== null && (
              <span>
                {t("list.synced", { time: formatDateTime(inst.lastSyncAt) })}
              </span>
            )}
          </div>
        </div>
        <div className="int-actions">
          <Button variant="primary" size="sm" to={detail}>
            {t("list.browse")}
          </Button>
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
                disconnect.mutate(inst.id);
              }
            }}
          >
            <Unplug className="icon" aria-hidden="true" />{" "}
            {t("installation.disconnect")}
          </Button>
        </div>
      </div>
      {unhealthy && (
        <div className="int-warn" role="alert">
          <span>
            {inst.state === "revoked"
              ? t("list.revoked")
              : inst.state === "suspended"
              ? t("list.suspended")
              : t("list.degraded")}
          </span>
          {inst.provider === "github" || inst.provider === "gitlab" ? (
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
          ) : null}
        </div>
      )}
    </div>
  );
}

function ConnectModal({
  workspaceId,
  onClose,
}: {
  workspaceId: string;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation(["integrations", "common"]);
  const me = useMeQuery().data;
  const providers = useWorkspaceProvidersQuery(workspaceId, true).data ?? [];
  const connect = useConnectInstallationMutation(workspaceId);
  const installUrl = useProviderInstallUrlMutation(workspaceId);
  // The local `fake` provider is a dev/testing aid — keep it out of the primary UI.
  const real = providers.filter((p) => p.provider !== "fake");
  const [advanced, setAdvanced] = useState(false);
  // Selection is by config id (multiple app configurations) so two apps of one provider are distinct.
  const [manualConfigId, setManualConfigId] = useState(providers[0]?.id ?? "");
  const [installationId, setInstallationId] = useState("");
  const isAdmin = me !== undefined && can(me, "settings:admin");
  // Providers load async, so the manual select's state may still be "" — fall back to the
  // first provider so the advanced Connect isn't stuck disabled.
  const manualSelected = manualConfigId || providers[0]?.id || "";

  return (
    <Modal
      labelledBy="connect-title"
      onClose={onClose}
      initialFocus="[data-connect-first]"
    >
      <div className="fmodal">
        <div className="fmodal-head">
          <span className="fmodal-glyph" aria-hidden="true"><Plug className="icon" /></span>
          <h3 id="connect-title" className="fmodal-title">{t("connect.title")}</h3>
          <button type="button" className="fmodal-x" onClick={onClose} aria-label={t("actions.close", { ns: "common" })}>
            <X className="icon" aria-hidden="true" />
          </button>
        </div>
        <div className="fmodal-body">
          {real.length === 0 ? (
            <div className="int-empty-note">
              <p>{t("connect.none")}</p>
              {isAdmin ? (
                <>
                  <p>{t("connect.adminSetup")}</p>
                  <Button to="/admin/source-control" variant="secondary" size="sm">{t("connect.adminSetupCta")}</Button>
                </>
              ) : (
                <p>{t("connect.askAdmin")}</p>
              )}
            </div>
          ) : (
            <div className="scm-provider-picker">
              {real.map((p, i) => (
                <div key={p.id} className="scm-provider-option">
                  <div className="int-main">
                    <div className="int-title">{p.label ?? p.displayName}</div>
                    <div className="int-meta">
                      {supportsRedirect(p)
                        ? t("connect.redirectHelp", { provider: p.label ?? p.displayName })
                        : t("connect.idHelp")}
                    </div>
                  </div>
                  {supportsRedirect(p) ? (
                    <Button
                      {...(i === 0 ? { "data-connect-first": true } : {})}
                      variant="primary"
                      disabled={installUrl.isPending}
                      onClick={() =>
                        installUrl.mutate(
                          { configId: p.id },
                          {
                            onSuccess: ({ url }) => window.location.assign(url),
                          }
                        )
                      }
                    >
                      {t("connect.connectProvider", {
                        provider: p.label ?? p.displayName,
                      })}
                    </Button>
                  ) : (
                    <Button
                      {...(i === 0 ? { "data-connect-first": true } : {})}
                      variant="secondary"
                      onClick={() => {
                        setAdvanced(true);
                        setManualConfigId(p.id);
                      }}
                    >
                      {t("connect.connectById")}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}

          {real.length > 0 && (
            <p className="field-hint scm-onboard-opt">
              {t("connect.autoOnboardHelp")}
            </p>
          )}

          {!advanced ? (
            <Button variant="ghost" size="sm" className="scm-advanced-toggle" onClick={() => setAdvanced(true)}>
              {t("connect.advanced")}
            </Button>
          ) : (
            <div className="scm-advanced">
              <label className="field">
                <span>{t("connect.provider")}</span>
                <select
                  value={manualSelected}
                  onChange={(e) => setManualConfigId(e.target.value)}
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label ?? p.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>{t("connect.installationId")}</span>
                <input
                  value={installationId}
                  onChange={(e) => setInstallationId(e.target.value)}
                  placeholder={t("connect.installationIdPlaceholder")}
                />
              </label>
            </div>
          )}
        </div>
        <div className="fmodal-foot">
          <Button type="button" variant="secondary" onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          {advanced && (
            <Button
              type="button"
              variant="primary"
              disabled={
                connect.isPending ||
                installationId.trim() === "" ||
                manualSelected === ""
              }
              onClick={() =>
                connect.mutate(
                  {
                    configId: manualSelected,
                    providerInstallationId: installationId.trim(),
                  },
                  { onSuccess: onClose }
                )
              }
            >
              {t("list.connect")}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function WorkspaceIntegrations({
  workspace,
}: {
  workspace: { id: string; name: string; slug: string };
}): JSX.Element {
  const { t } = useTranslation("integrations");
  const query = useWorkspaceInstallationsQuery(workspace.id, true);
  const installations = useMemo(() => query.data ?? [], [query.data]);
  const [connecting, setConnecting] = useState(false);
  const notify = useNotificationStore((s) => s.notify);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // After returning from a provider install redirect, land on the newest installation's
  // repository browser (the next onboarding step) rather than a dead-end toast.
  useEffect(() => {
    if (searchParams.get("connected") !== "1") return;
    notify("success", t("list.connected"));
    const next = new URLSearchParams(searchParams);
    next.delete("connected");
    setSearchParams(next, { replace: true });
    const newest = [...installations].sort(
      (a, b) => b.createdAt - a.createdAt
    )[0];
    if (newest !== undefined)
      navigate(
        `/w/${encodeURIComponent(
          workspace.slug
        )}/integrations/${encodeURIComponent(newest.id)}`
      );
  }, [
    searchParams,
    setSearchParams,
    notify,
    installations,
    navigate,
    workspace.slug,
    t,
  ]);

  const state = resolveState({
    isLoading: query.isLoading,
    error: query.error,
    isEmpty: installations.length === 0,
    messages: { empty: t("list.empty"), error: t("list.loadError") },
  });

  return (
    <div className="pd-stack">
      <div>
        <PageHeader
          title={t("list.title")}
          subtitle={t("list.subtitle")}
          actions={
            <Button variant="primary" onClick={() => setConnecting(true)}>
              <Plug className="icon" aria-hidden="true" /> {t("list.connect")}
            </Button>
          }
        />
        <DataList
          items={installations}
          itemKey={(i) => i.id}
          ariaLabel={t("list.label")}
          state={state.kind === "ready" ? undefined : state}
          emptyTitle={t("list.emptyTitle")}
          emptyActions={
            <Button variant="primary" onClick={() => setConnecting(true)}>
              <Plug className="icon" aria-hidden="true" /> {t("list.connect")}
            </Button>
          }
          renderItem={(i) => (
            <InstallationRow
              workspaceId={workspace.id}
              slug={workspace.slug}
              inst={i}
            />
          )}
        />
      </div>
      {installations.length > 0 && (
        <WorkspaceDeliveries workspaceId={workspace.id} />
      )}
      {connecting && (
        <ConnectModal
          workspaceId={workspace.id}
          onClose={() => setConnecting(false)}
        />
      )}
    </div>
  );
}
