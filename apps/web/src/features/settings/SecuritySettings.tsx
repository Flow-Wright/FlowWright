/** Security posture. Admins can toggle auth enforcement and the per-client rate
 * limit at runtime; webhooks and the secret key are configured at boot. */
import { useEffect, useState } from "react";
import type { MfaPolicy } from "@flowwright/api-contract";
import {
  useConfigQuery,
  useMeQuery,
  useUpdateConfigMutation,
} from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Select } from "../../shared/ui/Select";
import {
  SettingsSubPage,
  CollapsibleSection,
  Field,
  Yes,
  SourceHint,
} from "./widgets";
import { useTranslation } from "react-i18next";

export function SecuritySettings(): JSX.Element {
  const { t } = useTranslation(["settings", "common"]);
  const me = useMeQuery().data;
  const configQuery = useConfigQuery();
  const config = configQuery.data;
  const updateConfig = useUpdateConfigMutation();
  const confirm = useConfirm();
  const isAdmin = can(me, "settings:admin");

  const rl = config?.security.rateLimit;
  const [limit, setLimit] = useState("");
  const [windowMs, setWindowMs] = useState("");
  useEffect(() => {
    setLimit(rl ? String(rl.limit) : "");
    setWindowMs(rl ? String(rl.windowMs) : "60000");
  }, [rl?.limit, rl?.windowMs]);

  const state = resolveState({
    isLoading: configQuery.isLoading,
    error: configQuery.error,
    messages: {
      loading: t("security.loading"),
      error: t("security.loadError"),
    },
  });

  async function saveRateLimit(): Promise<void> {
    const n = Number(limit);
    const w = Number(windowMs);
    if (!(n > 0) || !(w > 0)) return;
    const ok = await confirm({
      title: t("security.saveRateLimitTitle"),
      body: t("security.saveRateLimitBody", {
        limit: Math.floor(n),
        window: Math.floor(w),
      }),
      confirmLabel: t("common:actions.save"),
    });
    if (!ok) return;
    updateConfig.mutate({
      rateLimit: { limit: Math.floor(n), windowMs: Math.floor(w) },
    });
  }

  async function setAuthMode(mode: "required" | "disabled"): Promise<void> {
    if (mode === "disabled") {
      const ok = await confirm({
        title: t("security.disableAuthTitle"),
        body: t("security.disableAuthBody"),
        confirmLabel: t("security.disableAuthConfirm"),
        danger: true,
      });
      if (!ok) return;
    } else {
      const ok = await confirm({
        title: t("shared.confirmChangeTitle"),
        body: t("shared.confirmChangeBody"),
      });
      if (!ok) return;
    }
    updateConfig.mutate({ authMode: mode });
  }

  return (
    <SettingsSubPage
      title={t("security.title")}
      subtitle={t("security.subtitle")}
    >
      {config?.auth.open === true && (
        <div className="set-warn" role="alert">
          {isAdmin ? t("security.openAdmin") : t("security.openUser")}
        </div>
      )}
      {state.kind !== "ready" || config === undefined ? (
        <StateView state={state} inline />
      ) : (
        <>
          <section className="set-section">
            <Field label={t("security.authMode")}>
              <span className="badge">{config.auth.mode}</span>{" "}
              <SourceHint source={config.sources?.authMode} />
            </Field>
            <Field label={t("security.auth")}>
              <Yes
                on={config.auth.configured}
                yes={t("security.enforced")}
                no={t("security.open")}
              />
            </Field>
            <Field label={t("security.users")}>{config.auth.users}</Field>
            <Field label={t("security.webhooks")}>
              <Yes
                on={config.security.webhookConfigured}
                yes={t("security.enabled")}
                no={t("security.off")}
              />
            </Field>
            <Field label={t("security.secretKey")}>
              <Yes
                on={config.security.secretKeyConfigured}
                yes={t("security.configured")}
                no={t("security.off")}
              />
            </Field>
            <Field label={t("security.rateLimiting")}>
              <Yes
                on={config.security.rateLimitConfigured}
                yes={t("security.on")}
                no={t("security.off")}
              />
              {rl !== undefined && (
                <span className="set-env">
                  {" "}
                  {rl.limit} / {Math.round(rl.windowMs / 1000)}s
                </span>
              )}{" "}
              <SourceHint source={config.sources?.rateLimit} />
            </Field>
          </section>

          {isAdmin && (
            <CollapsibleSection title={t("security.authentication")}>
              <div className="meta">
                {config.auth.configured
                  ? t("security.authEnforcedHelp")
                  : t("security.authDisabledHelp")}
                {config.sources?.authMode === "file" &&
                  ` ${t("security.fileSource")}`}
              </div>
              <div className="token-form">
                {config.auth.configured ? (
                  <button
                    type="button"
                    className="set-danger"
                    disabled={updateConfig.isPending}
                    onClick={() => setAuthMode("disabled")}
                  >
                    {updateConfig.isPending
                      ? t("common:actions.saving")
                      : t("security.disableAuthentication")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="set-primary"
                    disabled={updateConfig.isPending}
                    onClick={() => setAuthMode("required")}
                  >
                    {updateConfig.isPending
                      ? t("common:actions.saving")
                      : t("security.enableAuthentication")}
                  </button>
                )}
              </div>
            </CollapsibleSection>
          )}

          {(() => {
            const policy: MfaPolicy = config.auth.mfaPolicy ?? "optional";
            const fileOwned = config.sources?.mfaPolicy === "file";
            // All three policies are selectable. A binary control here used to
            // render `required_privileged` as "on" and rewrite it to
            // `required_all` on the next toggle — silently widening enforcement
            // the server had been told to scope to privileged accounts.
            const RANK: Record<MfaPolicy, number> = { optional: 0, required_privileged: 1, required_all: 2 };
            const LABEL: Record<MfaPolicy, string> = {
              optional: t("security.mfaOff"),
              required_privileged: t("security.mfaPrivileged"),
              required_all: t("security.mfaOn"),
            };
            const setPolicy = async (next: MfaPolicy): Promise<void> => {
              if (next === policy) return;
              if (RANK[next] > RANK[policy]) {
                const unenrolled = (config.auth.mfaHumans ?? 0) - (config.auth.mfaEnrolled ?? 0);
                if (!(await confirm({ title: t("security.mfaStricterTitle"), body: t("security.mfaStricterBody", { count: unenrolled }), confirmLabel: t("security.mfaApply") }))) return;
              } else if (!(await confirm({ title: t("shared.confirmChangeTitle"), body: t("shared.confirmChangeBody") }))) return;
              // The update hook applies step-up re-verification when required.
              updateConfig.mutate({ mfaPolicy: next });
            };
            return (
              <CollapsibleSection
                title={t("security.mfa")}
                subtitle={t("security.mfaHelp")}
              >
                <Field label={t("security.mfaEnforce")}>
                  {/* Editable by admins unless the config file owns the value (config-as-code
                      precedence). An env/default value stays UI-editable — the override persists. */}
                  {isAdmin && !fileOwned ? (
                    <Select
                      ariaLabel={t("security.mfaEnforce")}
                      value={policy}
                      disabled={updateConfig.isPending}
                      options={[
                        { value: "optional", label: LABEL.optional },
                        { value: "required_privileged", label: LABEL.required_privileged },
                        { value: "required_all", label: LABEL.required_all },
                      ]}
                      onChange={(v) => void setPolicy(v as MfaPolicy)}
                    />
                  ) : (
                    <span className="badge">{LABEL[policy]}</span>
                  )}{" "}
                  <SourceHint source={config.sources?.mfaPolicy} />
                </Field>
                {!config.auth.configured && <div className="set-hint">{t("security.mfaOpenWarning")}</div>}
              </CollapsibleSection>
            );
          })()}

          {(() => {
            const open = (config.auth.registration ?? "closed") === "open";
            const fileOwned = config.sources?.registrationMode === "file";
            const setOpen = async (next: boolean): Promise<void> => {
              // Opening grants any network visitor a real member account with Default
              // access — a deliberate, confirmed action.
              if (next && !(await confirm({ title: t("security.registrationOpenTitle"), body: t("security.registrationOpenBody"), confirmLabel: t("security.registrationOpenConfirm") }))) return;
              if (!next && !(await confirm({ title: t("shared.confirmChangeTitle"), body: t("shared.confirmChangeBody") }))) return;
              // The update hook applies step-up re-verification when required.
              updateConfig.mutate({ registrationMode: next ? "open" : "closed" });
            };
            return (
              <CollapsibleSection
                title={t("security.registration")}
                subtitle={t("security.registrationHelp")}
              >
                <Field label={t("security.registrationMode")}>
                  {isAdmin && !fileOwned ? (
                    <Select
                      ariaLabel={t("security.registrationMode")}
                      value={open ? "open" : "closed"}
                      disabled={updateConfig.isPending}
                      options={[
                        { value: "closed", label: t("security.registrationClosed") },
                        { value: "open", label: t("security.registrationOpen") },
                      ]}
                      onChange={(v) => void setOpen(v === "open")}
                    />
                  ) : (
                    <span className="badge">{open ? t("security.registrationOpen") : t("security.registrationClosed")}</span>
                  )}{" "}
                  <SourceHint source={config.sources?.registrationMode} />
                </Field>
                {open && <div className="set-hint">{t("security.registrationEmailWarning")}</div>}
                {!config.auth.configured && <div className="set-hint">{t("security.registrationOpenAuthWarning")}</div>}
              </CollapsibleSection>
            );
          })()}

          {isAdmin && (
            <CollapsibleSection
              title={t("security.rateLimit")}
              subtitle={t("security.rateLimitHelp")}
            >
              <form
                className="token-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveRateLimit();
                }}
              >
                <input
                  aria-label={t("security.requests")}
                  type="number"
                  min="1"
                  value={limit}
                  onChange={(e) => setLimit(e.target.value)}
                  placeholder={t("security.requestsPlaceholder")}
                />
                <span className="meta">{t("security.per")}</span>
                <input
                  aria-label={t("security.windowMs")}
                  type="number"
                  min="1"
                  value={windowMs}
                  onChange={(e) => setWindowMs(e.target.value)}
                  placeholder={t("security.windowPlaceholder")}
                />
                <span className="meta">{t("security.milliseconds")}</span>
                <button
                  type="submit"
                  className="set-primary"
                  disabled={updateConfig.isPending}
                >
                  {updateConfig.isPending
                    ? t("common:actions.saving")
                    : t("common:actions.save")}
                </button>
                {config.security.rateLimitConfigured && (
                  <button
                    type="button"
                    disabled={updateConfig.isPending}
                    onClick={() => updateConfig.mutate({ rateLimit: null })}
                  >
                    {t("security.disable")}
                  </button>
                )}
              </form>
            </CollapsibleSection>
          )}
        </>
      )}
    </SettingsSubPage>
  );
}
