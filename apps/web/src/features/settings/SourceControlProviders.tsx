/**
 * Admin management of source-control provider *apps* (multiple app configurations): the
 * instance-level GitHub App / GitLab OAuth-app registrations. DB-backed and admin-
 * managed (not config-as-code) — saving here rebuilds the live provider registry, so
 * workspaces can connect immediately. Multiple apps of the same provider can coexist,
 * each with its own per-config callback/webhook URLs. Gated to `settings:admin`;
 * secrets are write-only.
 */
import { useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { Check, ChevronRight, ClipboardCopy, GitBranch, Plus, X } from "lucide-react";
import type { SourceControlProviderConfigDto } from "@flowwright/api-contract";
import "../../styles/admin.css";
import {
  useMeQuery,
  useSourceControlProvidersQuery,
  useCreateSourceControlProviderMutation,
  useUpdateSourceControlProviderMutation,
  useDeleteSourceControlProviderMutation,
  useTestSourceControlProviderMutation,
  useConnectSourceControlProviderMutation,
} from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { PageHeader } from "../../shared/ui/PageHeader";
import { Button } from "../../shared/ui/Button";
import { Modal } from "../../shared/ui/Modal";
import { RevealInput } from "../../shared/ui/RevealInput";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { GithubMark, GitlabMark } from "../../shared/ui/BrandMarks";
import { useNotificationStore } from "../../shared/lib/notifications";
import { useTranslation } from "react-i18next";

// i18n-ignore -- provider identifiers, URLs, and key delimiters are fixed technical examples.
const GITHUB_SLUG_EXAMPLE = "flowwright-ci";
const GITHUB_BASE_URL_EXAMPLE = "https://github.example.com";
const GITHUB_PRIVATE_KEY_EXAMPLE = "-----BEGIN RSA PRIVATE KEY-----";
const GITHUB_CLIENT_ID_EXAMPLE = "Iv1.abc123";
const GITLAB_BASE_URL_EXAMPLE = "https://gitlab.example.com";

type ProviderKind = "github" | "gitlab";

/** A read-only URL row with a copy button — the values the admin pastes into the
 * provider's app settings. */
function CopyUrl({
  label,
  url,
}: {
  label: string;
  url: string | null;
}): JSX.Element {
  const { t } = useTranslation("settings");
  const notify = useNotificationStore((s) => s.notify);
  const [copied, setCopied] = useState(false);
  if (url === null)
    return (
      <div className="set-field">
        <span className="set-label">{label}</span>
        <span className="set-value meta">
          <Link to="/admin/settings/server" className="linklike">
            {t("sourceControl.configureBaseUrl")}
          </Link>
        </span>
      </div>
    );
  return (
    <div className="set-field">
      <span className="set-label">{label}</span>
      <span className="set-value scm-url">
        <code>{url}</code>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t("sourceControl.copy", { label })}
          onClick={() => {
            void navigator.clipboard?.writeText(url).then(
              () => {
                setCopied(true);
                notify("success", t("sourceControl.copied", { label }));
                setTimeout(() => setCopied(false), 1500);
              },
              () => notify("error", t("sourceControl.copyError"))
            );
          }}
        >
          {copied ? (
            <Check className="icon" aria-hidden="true" />
          ) : (
            <ClipboardCopy className="icon" aria-hidden="true" />
          )}
        </Button>
      </span>
    </div>
  );
}

/** Shared label field (multiple app configurations): distinguishes two apps of one provider. */
function LabelField({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}): JSX.Element {
  const { t } = useTranslation("settings");
  return (
    <label className="field">
      <span>
        {t("sourceControl.label")}{" "}
        <span className="meta">({t("sourceControl.optional")})</span>
      </span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={t("sourceControl.labelPlaceholder")}
      />
      <span className="field-hint">{t("sourceControl.labelHint")}</span>
    </label>
  );
}

/** Save/cancel footer shared by both provider forms. */
function FormFoot({
  saveLabel,
  canSave,
  pending,
  onCancel,
}: {
  saveLabel: string;
  canSave: boolean;
  pending: boolean;
  onCancel?: () => void;
}): JSX.Element {
  const { t } = useTranslation("settings");
  return (
    <div className="scm-form-foot">
      {onCancel && (
        <Button type="button" variant="secondary" onClick={onCancel}>
          {t("sourceControl.cancel")}
        </Button>
      )}
      <Button type="submit" variant="primary" disabled={!canSave || pending}>
        {saveLabel}
      </Button>
    </div>
  );
}

/** Which mutation a form drives: `null` cfg → create (POST), else update (PATCH by id). */
function useSaveProvider(cfg: SourceControlProviderConfigDto | null) {
  const create = useCreateSourceControlProviderMutation();
  const update = useUpdateSourceControlProviderMutation();
  const m = cfg === null ? create : update;
  const save = (req: Parameters<typeof create.mutate>[0], onSuccess: () => void): void => {
    if (cfg === null) create.mutate(req, { onSuccess });
    else update.mutate({ id: cfg.id, req }, { onSuccess });
  };
  return { save, pending: m.isPending };
}

function GitHubForm({
  cfg,
  onDone,
}: {
  cfg: SourceControlProviderConfigDto | null;
  onDone?: () => void;
}): JSX.Element {
  const { t } = useTranslation("settings");
  const { save, pending } = useSaveProvider(cfg);
  const hasSecret = cfg?.hasSecret ?? false;
  const [label, setLabel] = useState(cfg?.label ?? "");
  const [appId, setAppId] = useState(cfg?.appId ?? "");
  const [appSlug, setAppSlug] = useState(cfg?.appSlug ?? "");
  const [clientId, setClientId] = useState(cfg?.clientId ?? "");
  const [baseUrl, setBaseUrl] = useState(cfg?.baseUrl ?? "");
  const [privateKey, setPrivateKey] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const canSave =
    appId.trim() !== "" &&
    appSlug.trim() !== "" &&
    (hasSecret || (privateKey.trim() !== "" && webhookSecret.trim() !== ""));
  return (
    <form
      className="scm-form"
      onSubmit={(e) => {
        e.preventDefault();
        save(
          {
            provider: "github",
            ...(label.trim() !== "" ? { label: label.trim() } : {}),
            appId: appId.trim(),
            appSlug: appSlug.trim(),
            ...(clientId.trim() !== "" ? { clientId: clientId.trim() } : {}),
            ...(baseUrl.trim() !== "" ? { baseUrl: baseUrl.trim() } : {}),
            ...(privateKey.trim() !== "" ? { privateKey } : {}),
            ...(webhookSecret.trim() !== "" ? { webhookSecret } : {}),
            ...(clientSecret.trim() !== "" ? { clientSecret } : {}),
          },
          () => {
            setPrivateKey("");
            setWebhookSecret("");
            setClientSecret("");
            onDone?.();
          }
        );
      }}
    >
      <LabelField value={label} onChange={setLabel} />
      <label className="field">
        <span>{t("sourceControl.appId")}</span>
        <input value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="123456" />
      </label>
      <label className="field">
        <span>{t("sourceControl.appSlug")}</span>
        <input value={appSlug} onChange={(e) => setAppSlug(e.target.value)} placeholder={GITHUB_SLUG_EXAMPLE} />
        <span className="field-hint">{t("sourceControl.appSlugHint")}</span>
      </label>
      <label className="field">
        <span>
          {t("sourceControl.baseUrl")} <span className="meta">({t("sourceControl.optional")})</span>
        </span>
        <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={GITHUB_BASE_URL_EXAMPLE} />
      </label>
      <label className="field">
        <span>
          {t("sourceControl.privateKey")}{" "}
          {hasSecret && <span className="meta">({t("sourceControl.leaveBlank")})</span>}
        </span>
        <textarea
          className="scm-secret"
          value={privateKey}
          onChange={(e) => setPrivateKey(e.target.value)}
          rows={3}
          placeholder={hasSecret ? `•••••• ${t("sourceControl.stored")}` : GITHUB_PRIVATE_KEY_EXAMPLE}
        />
      </label>
      <label className="field">
        <span>
          {t("sourceControl.webhookSecret")}{" "}
          {hasSecret && <span className="meta">({t("sourceControl.leaveBlank")})</span>}
        </span>
        <RevealInput
          value={webhookSecret}
          onChange={setWebhookSecret}
          ariaLabel={t("sourceControl.webhookSecret")}
          placeholder={hasSecret ? `•••••• ${t("sourceControl.stored")}` : t("sourceControl.strongRandom")}
        />
      </label>
      <label className="field">
        <span>
          {t("sourceControl.oauthClientId")} <span className="meta">({t("sourceControl.optional")})</span>
        </span>
        <input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder={GITHUB_CLIENT_ID_EXAMPLE} />
      </label>
      <label className="field">
        <span>
          {t("sourceControl.oauthClientSecret")} <span className="meta">({t("sourceControl.optional")})</span>
        </span>
        <RevealInput
          value={clientSecret}
          onChange={setClientSecret}
          ariaLabel={t("sourceControl.oauthClientSecret")}
          placeholder={hasSecret ? `•••••• ${t("sourceControl.stored")}` : ""}
        />
      </label>
      {cfg === null && <p className="meta">{t("sourceControl.urlsAfterSave")}</p>}
      <FormFoot saveLabel={t("sourceControl.saveGithub")} canSave={canSave} pending={pending} {...(onDone ? { onCancel: onDone } : {})} />
    </form>
  );
}

function GitLabForm({
  cfg,
  onDone,
}: {
  cfg: SourceControlProviderConfigDto | null;
  onDone?: () => void;
}): JSX.Element {
  const { t } = useTranslation("settings");
  const { save, pending } = useSaveProvider(cfg);
  const hasSecret = cfg?.hasSecret ?? false;
  const [label, setLabel] = useState(cfg?.label ?? "");
  const [clientId, setClientId] = useState(cfg?.clientId ?? "");
  const [baseUrl, setBaseUrl] = useState(cfg?.baseUrl ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const canSave = clientId.trim() !== "" && (hasSecret || clientSecret.trim() !== "");
  return (
    <form
      className="scm-form"
      onSubmit={(e) => {
        e.preventDefault();
        save(
          {
            provider: "gitlab",
            ...(label.trim() !== "" ? { label: label.trim() } : {}),
            clientId: clientId.trim(),
            ...(baseUrl.trim() !== "" ? { baseUrl: baseUrl.trim() } : {}),
            ...(clientSecret.trim() !== "" ? { clientSecret } : {}),
          },
          () => {
            setClientSecret("");
            onDone?.();
          }
        );
      }}
    >
      <LabelField value={label} onChange={setLabel} />
      <label className="field">
        <span>{t("sourceControl.applicationId")}</span>
        <input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder={t("sourceControl.applicationIdPlaceholder")} />
      </label>
      <label className="field">
        <span>
          {t("sourceControl.baseUrl")} <span className="meta">({t("sourceControl.optional")})</span>
        </span>
        <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={GITLAB_BASE_URL_EXAMPLE} />
      </label>
      <label className="field">
        <span>
          {t("sourceControl.clientSecret")}{" "}
          {hasSecret && <span className="meta">({t("sourceControl.leaveBlank")})</span>}
        </span>
        <RevealInput
          value={clientSecret}
          onChange={setClientSecret}
          ariaLabel={t("sourceControl.clientSecret")}
          placeholder={hasSecret ? `•••••• ${t("sourceControl.stored")}` : t("sourceControl.applicationSecretPlaceholder")}
        />
      </label>
      {cfg === null && <p className="meta">{t("sourceControl.urlsAfterSave")}</p>}
      <FormFoot saveLabel={t("sourceControl.saveGitlab")} canSave={canSave} pending={pending} {...(onDone ? { onCancel: onDone } : {})} />
    </form>
  );
}

function ProviderForm({
  provider,
  cfg,
  onDone,
}: {
  provider: ProviderKind;
  cfg: SourceControlProviderConfigDto | null;
  onDone?: () => void;
}): JSX.Element {
  return provider === "github" ? (
    <GitHubForm cfg={cfg} {...(onDone ? { onDone } : {})} />
  ) : (
    <GitLabForm cfg={cfg} {...(onDone ? { onDone } : {})} />
  );
}

/** One configured app: header with label/status + expand-to-edit body (per-config URLs). */
function ProviderCard({ cfg }: { cfg: SourceControlProviderConfigDto }): JSX.Element {
  const { t } = useTranslation("settings");
  const del = useDeleteSourceControlProviderMutation();
  const test = useTestSourceControlProviderMutation();
  const connect = useConnectSourceControlProviderMutation();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const name = cfg.label ?? cfg.displayName;
  // A real credential check is GitHub-only (App JWT → GET /app); GitLab OAuth can't
  // self-verify, so no button there.
  const canTest = cfg.provider === "github" && cfg.configured;
  return (
    <section className="scm-card">
      <header className="scm-card-head">
        <span className="int-icon" aria-hidden="true">
          <GitBranch className="icon" />
        </span>
        <div className="int-main">
          <div className="int-title">
            {name}
            <span className="badge badge--dim">{cfg.displayName}</span>
            <span className={`badge badge--${cfg.configured ? "ok" : "dim"}`}>
              {cfg.configured ? t("sourceControl.configured") : t("sourceControl.notConfigured")}
            </span>
          </div>
          <div className="int-meta">
            {cfg.provider === "github"
              ? t("sourceControl.githubDescription")
              : t("sourceControl.gitlabDescription")}
          </div>
        </div>
        <div className="int-actions">
          {cfg.configured && (
            <Button variant="primary" size="sm" disabled={connect.isPending} onClick={() => connect.mutate(cfg.id)}>
              {t("sourceControl.connect")}
            </Button>
          )}
          {canTest && (
            <Button variant="secondary" size="sm" disabled={test.isPending} onClick={() => test.mutate(cfg.id)}>
              {t("sourceControl.testConnection")}
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => setOpen((v) => !v)}>
            {open ? t("sourceControl.hide") : t("sourceControl.edit")}
          </Button>
          <Button
            variant="danger"
            size="sm"
            disabled={del.isPending}
            onClick={async () => {
              if (
                await confirm({
                  title: t("sourceControl.removeTitle", { name }),
                  body: t("sourceControl.removeBody"),
                  danger: true,
                  confirmLabel: t("sourceControl.remove"),
                })
              )
                del.mutate(cfg.id);
            }}
          >
            {t("sourceControl.remove")}
          </Button>
        </div>
      </header>
      {open && (
        <div className="scm-card-body">
          <div className="scm-urls">
            <CopyUrl
              label={cfg.provider === "github" ? t("sourceControl.setupCallbackUrl") : t("sourceControl.redirectUri")}
              url={cfg.callbackUrl}
            />
            <CopyUrl label={t("sourceControl.accountCallbackUrl")} url={cfg.accountCallbackUrl} />
            <CopyUrl label={t("sourceControl.webhookUrl")} url={cfg.webhookUrl} />
          </div>
          <ProviderForm provider={cfg.provider as ProviderKind} cfg={cfg} />
        </div>
      )}
    </section>
  );
}

/** Add-app modal: pick a provider type, then fill its create form. Exported so the
 * getting-started wizard can reuse the exact provider-connect flow (no duplication). */
export function AddAppModal({ onClose }: { onClose: () => void }): JSX.Element {
  const { t } = useTranslation("settings");
  const [provider, setProvider] = useState<ProviderKind | null>(null);
  return (
    <Modal labelledBy="scm-add-title" onClose={onClose}>
      <div className="fmodal scm-add">
        <div className="fmodal-head">
          <span className="fmodal-glyph" aria-hidden="true">
            <GitBranch className="icon" />
          </span>
          <h3 id="scm-add-title" className="fmodal-title">
            {t("sourceControl.addTitle")}
          </h3>
          <button
            type="button"
            className="fmodal-x"
            onClick={onClose}
            aria-label={t("actions.close", { ns: "common" })}
          >
            <X className="icon" aria-hidden="true" />
          </button>
        </div>
        <div className="fmodal-body">
          {provider === null ? (
            <div className="scm-add-pick">
              <p className="meta">{t("sourceControl.chooseProvider")}</p>
              <button type="button" className="scm-choice" onClick={() => setProvider("github")}>
                <span className="scm-choice-icon" aria-hidden="true">
                  <GithubMark className="scm-choice-mark" />
                </span>
                <span className="scm-choice-text">
                  {/* i18n-ignore -- provider brand name */}
                  <span className="scm-choice-name">GitHub</span>
                  <span className="scm-choice-desc">{t("sourceControl.addGithubDesc")}</span>
                </span>
                <ChevronRight className="icon scm-choice-chevron" aria-hidden="true" />
              </button>
              <button type="button" className="scm-choice" onClick={() => setProvider("gitlab")}>
                <span className="scm-choice-icon" aria-hidden="true">
                  <GitlabMark className="scm-choice-mark" />
                </span>
                <span className="scm-choice-text">
                  {/* i18n-ignore -- provider brand name */}
                  <span className="scm-choice-name">GitLab</span>
                  <span className="scm-choice-desc">{t("sourceControl.addGitlabDesc")}</span>
                </span>
                <ChevronRight className="icon scm-choice-chevron" aria-hidden="true" />
              </button>
            </div>
          ) : (
            <ProviderForm provider={provider} cfg={null} onDone={onClose} />
          )}
        </div>
      </div>
    </Modal>
  );
}

export function SourceControlProviders(): JSX.Element {
  const { t } = useTranslation("settings");
  const me = useMeQuery().data;
  const [adding, setAdding] = useState(false);
  const query = useSourceControlProvidersQuery(me === undefined || can(me, "settings:admin"));
  if (me !== undefined && !can(me, "settings:admin"))
    return <Navigate to="/admin/settings" replace />;
  const providers = query.data ?? [];
  const state = resolveState({
    isLoading: query.isLoading,
    error: query.error,
    isEmpty: providers.length === 0,
    messages: {
      empty: t("sourceControl.empty"),
      error: t("sourceControl.loadError"),
    },
  });
  const addButton = (
    <Button variant="primary" onClick={() => setAdding(true)}>
      <Plus className="icon" aria-hidden="true" /> {t("sourceControl.addApp")}
    </Button>
  );
  return (
    <div className="pd-stack">
      <PageHeader title={t("sourceControl.title")} subtitle={t("sourceControl.subtitle")} actions={addButton} />
      {state.kind !== "ready" ? (
        <StateView
          state={state}
          title={t("sourceControl.emptyTitle")}
          {...(state.kind === "empty" ? { actions: addButton } : {})}
        />
      ) : (
        <div className="scm-cards">
          {providers.map((p) => (
            <ProviderCard key={p.id} cfg={p} />
          ))}
        </div>
      )}
      {adding && <AddAppModal onClose={() => setAdding(false)} />}
    </div>
  );
}
