/** Server facts (read-only, env-driven) + the runtime-editable log level. */
import { useEffect, useState } from "react";
import {
  useConfigQuery,
  useHealthQuery,
  useMeQuery,
  useReloadConfigMutation,
  useUpdateConfigMutation,
} from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Select } from "../../shared/ui/Select";
import {
  SettingsSubPage,
  CollapsibleSection,
  Field,
  SourceHint,
} from "./widgets";
import { OutboundProxySettings } from "./OutboundProxySettings";
import { EmailSettings } from "./EmailSettings";
import { useTranslation } from "react-i18next";
import { formatDuration } from "../../i18n/format";

const LEVELS = ["debug", "info", "warn", "error"] as const;
const LEVEL_OPTS = [
  { value: "debug", color: "var(--dim)" },
  { value: "info" },
  { value: "warn", color: "var(--warn)" },
  { value: "error", color: "var(--fail)" },
];
// i18n-ignore -- URL is an intentionally fixed technical example.
const BASE_URL_EXAMPLE = "https://flowwright.example.com";

export function ServerSettings(): JSX.Element {
  const { t } = useTranslation(["settings", "common"]);
  const me = useMeQuery().data;
  const health = useHealthQuery().data;
  const config = useConfigQuery().data;
  const updateConfig = useUpdateConfigMutation();
  const reloadConfig = useReloadConfigMutation();
  const confirm = useConfirm();
  const isAdmin = can(me, "settings:admin");

  const confirmChange = (): Promise<boolean> =>
    confirm({
      title: t("shared.confirmChangeTitle"),
      body: t("shared.confirmChangeBody"),
    });

  // Public base URL — a runtime-editable knob. Seed from the stored value,
  // or *detect* the current browser origin as a suggestion when unset (safe: an admin
  // still confirms it; we never trust request headers to build webhook/callback URLs).
  const detectedOrigin =
    typeof window !== "undefined" ? window.location.origin : "";
  const [baseUrl, setBaseUrl] = useState("");
  useEffect(() => {
    setBaseUrl(config?.infra?.externalBaseUrl ?? detectedOrigin);
  }, [config?.infra?.externalBaseUrl, detectedOrigin]);

  return (
    <SettingsSubPage title={t("server.title")} subtitle={t("server.subtitle")}>
      <section className="set-section">
        <Field label={t("server.status")}>
          <span className={`badge ${health?.status === "ok" ? "ok" : ""}`}>
            {health?.status ?? "—"}
          </span>
        </Field>
        <Field label={t("server.version")}>{health?.version ?? "—"}</Field>
        <Field label={t("server.uptime")}>
          {health ? formatDuration(health.uptimeMs) : "—"}
        </Field>
        <Field label={t("server.schemaVersion")}>
          {health?.schemaVersion ?? "—"}
        </Field>
        <Field label={t("server.store")}>{health?.checks.store ?? "—"}</Field>
        <Field label={t("server.logLevel")}>
          <span className="badge">{config?.runtime.logLevel ?? "—"}</span>{" "}
          <SourceHint source={config?.sources?.logLevel} />
        </Field>
        <Field label={t("server.port")}>
          <span className="badge">{config?.infra?.port ?? "—"}</span>{" "}
          <SourceHint source={config?.infra?.portSource} />
        </Field>
        <Field label={t("server.dataDir")}>
          {config?.infra?.dataDir !== undefined ? (
            <code>{config.infra.dataDir}</code>
          ) : (
            <span className="set-env">
              {isAdmin ? "—" : t("server.adminsOnly")}
            </span>
          )}
        </Field>
        <Field label={t("server.publicBaseUrl")}>
          {config?.infra?.externalBaseUrl ? (
            <code>{config.infra.externalBaseUrl}</code>
          ) : (
            <span className="set-env">{t("server.notSet")}</span>
          )}{" "}
          <SourceHint source={config?.sources?.externalBaseUrl} />
        </Field>
      </section>

      {isAdmin && config !== undefined && (
        <CollapsibleSection title={t("server.publicBaseUrl")}>
          <div className="meta">
            {t("server.publicBaseHelp")}
            {config.infra?.externalBaseUrl == null &&
              detectedOrigin !== "" &&
              ` ${t("server.detectedHelp", { origin: detectedOrigin })}`}
            {config.sources?.externalBaseUrl === "file" &&
              ` ${t("server.fileSource")}`}
          </div>
          <form
            className="token-form wide"
            onSubmit={(e) => {
              e.preventDefault();
              void (async () => {
                if (!(await confirmChange())) return;
                updateConfig.mutate({
                  externalBaseUrl:
                    baseUrl.trim() === "" ? null : baseUrl.trim(),
                });
              })();
            }}
          >
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={BASE_URL_EXAMPLE}
              aria-label={t("server.publicBaseUrl")}
            />
            {detectedOrigin !== "" && baseUrl.trim() !== detectedOrigin && (
              <button
                type="button"
                onClick={() => setBaseUrl(detectedOrigin)}
                disabled={updateConfig.isPending}
              >
                {t("server.detect")}
              </button>
            )}
            <button
              type="submit"
              disabled={
                updateConfig.isPending ||
                baseUrl.trim() === (config.infra?.externalBaseUrl ?? "")
              }
            >
              {t("common:actions.save")}
            </button>
          </form>
        </CollapsibleSection>
      )}

      {isAdmin && config !== undefined && (
        <CollapsibleSection title={t("server.logLevel")}>
          <div className="meta">
            {t("server.logLevelHelp")}
            {config.sources?.logLevel === "file" &&
              ` ${t("server.fileSource")}`}
          </div>
          <div className="token-form" style={{ maxWidth: 200 }}>
            <Select
              ariaLabel={t("server.logLevel")}
              options={LEVEL_OPTS}
              value={config.runtime.logLevel}
              onChange={(level) =>
                void (async () => {
                  if (!(await confirmChange())) return;
                  updateConfig.mutate({
                    logLevel: level as (typeof LEVELS)[number],
                  });
                })()
              }
              disabled={updateConfig.isPending}
            />
          </div>
        </CollapsibleSection>
      )}

      {isAdmin && (
        <CollapsibleSection
          title={t("server.configAsCode")}
          subtitle={t("server.configAsCodeHelp")}
        >
          <div className="token-form">
            <button
              type="button"
              onClick={() =>
                void (async () => {
                  if (!(await confirmChange())) return;
                  reloadConfig.mutate();
                })()
              }
              disabled={reloadConfig.isPending}
            >
              {reloadConfig.isPending
                ? t("server.reloading")
                : t("server.reloadConfig")}
            </button>
          </div>
        </CollapsibleSection>
      )}

      {isAdmin && <OutboundProxySettings />}
      {isAdmin && <EmailSettings />}
    </SettingsSubPage>
  );
}
