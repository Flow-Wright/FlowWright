import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  useChangePasswordMutation,
  useDeleteAccountMutation,
  useMeQuery,
  useRotateOwnTokenMutation,
  useUpdateProfileMutation,
} from "../../shared/lib/query";
import { RoleBadge } from "./RoleBadge";
import { MfaSection } from "./MfaSection";
import { ConnectedAccounts } from "./ConnectedAccounts";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { useStepUp } from "../../shared/ui/StepUpDialog";
import { RevealInput } from "../../shared/ui/RevealInput";
import { Button } from "../../shared/ui/Button";
import { LanguageSelector } from "../../i18n/LanguageSelector";
import { useNotificationStore } from "../../shared/lib/notifications";
import { useTranslation } from "react-i18next";
import { MailCheck, X } from "lucide-react";
import {
  useConfirmEmailVerificationMutation,
  useDeleteSubscriptionMutation,
  useMySubscriptionsQuery,
  useNotificationPreferencesQuery,
  useSaveDigestSettingsMutation,
  useSaveNotificationPreferencesMutation,
  useSendEmailVerificationMutation,
} from "../../shared/lib/query";
import { PreferenceMatrix } from "../notifications/PreferenceMatrix";
import { Modal } from "../../shared/ui/Modal";
import { Select } from "../../shared/ui/Select";
import { initials } from "../../shared/lib/identity";

export function ProfilePage(): JSX.Element {
  const { t } = useTranslation(["auth", "common", "notifications"]);
  const notify = useNotificationStore((s) => s.notify);
  const navigate = useNavigate();
  const confirm = useConfirm();
  const { runWithStepUp } = useStepUp();
  const me = useMeQuery();
  const user = me.data;

  const updateProfile = useUpdateProfileMutation();
  const rotateToken = useRotateOwnTokenMutation();
  const deleteAccount = useDeleteAccountMutation();
  const changePassword = useChangePasswordMutation();
  const notifPrefs = useNotificationPreferencesQuery(user?.open !== true);
  const saveNotifPrefs = useSaveNotificationPreferencesMutation();
  const subscriptions = useMySubscriptionsQuery(user?.open !== true);
  const deleteSubscription = useDeleteSubscriptionMutation();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [shownToken, setShownToken] = useState<string | null>(null);

  const sendVerify = useSendEmailVerificationMutation();
  const confirmVerify = useConfirmEmailVerificationMutation();
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [verifyCode, setVerifyCode] = useState("");
  const emailVerified = notifPrefs.data?.emailVerified === true;
  const emailChannelEnabled = notifPrefs.data?.emailChannelEnabled === true;
  // The current digest settings aren't exposed by any GET endpoint — the form
  // is persist-only, defaulting to the browser's zone and 08:00.
  const saveDigest = useSaveDigestSettingsMutation();
  const [digestTz, setDigestTz] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [digestHour, setDigestHour] = useState(8);
  const startVerify = (): void => {
    sendVerify.mutate(undefined, { onSuccess: () => { setVerifyCode(""); setVerifyOpen(true); } });
  };

  // Seed the editable fields once identity loads (and after a save refetches).
  useEffect(() => {
    setName(user?.name ?? "");
    setEmail(user?.email ?? "");
  }, [user?.name, user?.email]);

  const open = user?.open === true;
  const displayName = user?.name ?? user?.id ?? t("profile.account").toLocaleLowerCase();
  const profileDirty = user !== undefined && (name.trim() !== (user.name ?? "") || email.trim() !== (user.email ?? ""));

  return (
    <div className="profile">
      <div className="profile-head">
        <div className="profile-avatar" aria-hidden="true">{initials(displayName)}</div>
        <div>
          <div className="profile-name">
            <h2>{displayName}</h2>
            <RoleBadge me={user} />
          </div>
          <div className="profile-sub">{user?.email ? `${user.email} · ` : ""}{open ? t("profile.openServer") : t("profile.humanAccount")}</div>
        </div>
      </div>
      <div className="profile-intro">{t("profile.intro")}</div>
      <section className="fcard-section prefs"><div className="fcard-head">{t("profile.preferences")}</div><div className="fcard-body"><p className="profile-hint" style={{ marginTop: 0 }}>{t("profile.languageHelp")}</p><LanguageSelector /></div></section>

      {open && (
        <div className="set-warn" role="alert" style={{ marginBottom: 14 }}>{t("profile.openWarning")}</div>
      )}
      {user?.forcePasswordChange === true && (
        <div className="set-warn" role="alert" style={{ marginBottom: 14 }}>{t("profile.temporaryPasswordWarning")}</div>
      )}

      {/* Account */}
      <section className="fcard-section">
        <div className="fcard-head">{t("profile.account")}</div>
        <div className="fcard-body">
          <div className="profile-rows">
            <div className="fcard-row"><span className="k">{t("profile.userId")}</span><span className="v">{user?.id ?? "—"}</span></div>
            <div className="fcard-row"><span className="k">{t("profile.role")}</span><span className="v lime">{user?.role ? t(`profile.roles.${user.role}` as "profile.roles.admin") : "—"}{user?.role === "admin" ? ` · ${t("profile.fullAccess")}` : ""}</span></div>
          </div>
          {!open && (
            <form
              className="profile-form"
              onSubmit={(e) => {
                e.preventDefault();
                updateProfile.mutate({ name: name.trim(), email: email.trim() === "" ? null : email.trim() });
              }}
            >
              <div className="profile-grid">
                <div className="profile-field">
                  <label htmlFor="profile-name-input">{t("profile.username")}</label>
                  <input id="profile-name-input" aria-label={t("profile.name")} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("profile.usernamePlaceholder")} />
                </div>
                <div className="profile-field">
                  <label htmlFor="profile-email-input">{t("profile.email")} <span className="opt">{t("profile.optional")}</span></label>
                  <input id="profile-email-input" aria-label={t("profile.email")} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t("profile.emailPlaceholder")} />
                  {user?.email !== undefined && user.email !== null && user.email !== "" && (
                    emailVerified ? (
                      <span className="email-verified-badge">{t("email.verifiedBadge", { ns: "notifications" })}</span>
                    ) : emailChannelEnabled ? (
                      <Button variant="ghost" size="sm" loading={sendVerify.isPending} disabled={sendVerify.isPending} onClick={startVerify}>
                        {t("email.verify", { ns: "notifications" })}
                      </Button>
                    ) : (
                      <span className="profile-hint">{t("email.channelDisabledHint", { ns: "notifications" })}</span>
                    )
                  )}
                </div>
              </div>
              <div className="profile-actions">
                <Button variant="primary" type="submit" loading={updateProfile.isPending} disabled={updateProfile.isPending || !profileDirty}>{updateProfile.isPending ? t("actions.saving", { ns: "common" }) : t("actions.save", { ns: "common" })}</Button>
                <span className="profile-hint">{t("profile.signInHint")}</span>
              </div>
            </form>
          )}
          {!open && emailVerified && emailChannelEnabled && (
            <div className="profile-form">
              <div className="fcard-head" style={{ marginTop: 16 }}>{t("digest.title", { ns: "notifications" })}</div>
              <p className="profile-hint" style={{ marginTop: 0 }}>{t("digest.help", { ns: "notifications" })}</p>
              <div className="profile-grid">
                <div className="profile-field">
                  <label>{t("digest.timezone", { ns: "notifications" })}</label>
                  <Select
                    ariaLabel={t("digest.timezone", { ns: "notifications" })}
                    searchable
                    value={digestTz}
                    onChange={setDigestTz}
                    options={Intl.supportedValuesOf("timeZone").map((z) => ({ value: z }))}
                  />
                </div>
                <div className="profile-field">
                  <label>{t("digest.hour", { ns: "notifications" })}</label>
                  <Select
                    ariaLabel={t("digest.hour", { ns: "notifications" })}
                    value={String(digestHour)}
                    onChange={(v) => setDigestHour(Number(v))}
                    options={Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: `${String(h).padStart(2, "0")}:00` }))}
                  />
                </div>
              </div>
              <div className="profile-actions">
                <Button
                  variant="primary"
                  loading={saveDigest.isPending}
                  disabled={saveDigest.isPending}
                  onClick={() => saveDigest.mutate(
                    { timezone: digestTz, digestHour },
                    { onSuccess: () => notify("success", t("digest.savedToast", { ns: "notifications" })) }
                  )}
                >
                  {saveDigest.isPending ? t("actions.saving", { ns: "common" }) : t("actions.save", { ns: "common" })}
                </Button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Password */}
      {!open && (
        <section className="fcard-section">
          <div className="fcard-head">{t("profile.password")}</div>
          <div className="fcard-body">
            <form
              className="profile-form"
              onSubmit={(event) => {
                event.preventDefault();
                void runWithStepUp(() => changePassword.mutateAsync({ currentPassword: user?.forcePasswordChange ? undefined : currentPassword, password }))
                  .then(() => { setCurrentPassword(""); setPassword(""); setConfirmPw(""); navigate("/login"); })
                  .catch(() => {});
              }}
            >
              <div className="profile-stack">
                {user?.forcePasswordChange !== true && (
                  <div className="profile-field">
                    <label htmlFor="profile-cur-pw">{t("profile.currentPassword")}</label>
                    <RevealInput id="profile-cur-pw" ariaLabel={t("profile.currentPassword")} autoComplete="current-password" value={currentPassword} onChange={setCurrentPassword} placeholder={t("profile.currentPasswordPlaceholder")} />
                  </div>
                )}
                <div className="profile-field">
                  <label htmlFor="profile-new-pw">{t("profile.newPassword")}</label>
                  <RevealInput id="profile-new-pw" ariaLabel={t("profile.newPassword")} value={password} onChange={setPassword} placeholder={t("profile.newPasswordPlaceholder")} />
                </div>
                <div className="profile-field">
                  <label htmlFor="profile-confirm-pw">{t("profile.confirmPassword")}</label>
                  <RevealInput id="profile-confirm-pw" ariaLabel={t("profile.confirmPassword")} value={confirmPw} onChange={setConfirmPw} placeholder={t("profile.confirmPasswordPlaceholder")} />
                </div>
              </div>
              <div className="profile-actions">
                <Button variant="primary" type="submit" loading={changePassword.isPending} disabled={changePassword.isPending || password.length < 12 || password !== confirmPw}>{changePassword.isPending ? t("actions.saving", { ns: "common" }) : t("profile.changePassword")}</Button>
                <span className="profile-hint">
                  {confirmPw !== "" && password !== confirmPw ? t("profile.passwordMismatch") : t("profile.passwordHint")}
                </span>
              </div>
            </form>
          </div>
        </section>
      )}

      {/* Multi-factor authentication */}
      {!open && <MfaSection />}

      {/* Connected source-control accounts */}
      {!open && <ConnectedAccounts />}

      {/* Notification preferences + watched resources */}
      {!open && (
        <section className="fcard-section">
          <div className="fcard-head">{t("preferences.title", { ns: "notifications" })}</div>
          <div className="fcard-body">
            <p className="profile-hint" style={{ marginTop: 0 }}>{t("preferences.help", { ns: "notifications" })}</p>
            <PreferenceMatrix
              data={notifPrefs.data}
              workspaceId=""
              categories={["run", "membership", "operational"]}
              onSave={(body) => saveNotifPrefs.mutate(body)}
              saving={saveNotifPrefs.isPending}
              emailLocked={notifPrefs.data === undefined || emailVerified ? undefined : emailChannelEnabled ? "unverified" : "channelDisabled"}
              onVerify={startVerify}
            />
            <div className="fcard-head" style={{ marginTop: 16 }}>{t("subscriptions.title", { ns: "notifications" })}</div>
            {(subscriptions.data ?? []).length === 0 ? (
              <p className="profile-hint">{t("subscriptions.empty", { ns: "notifications" })}</p>
            ) : (
              <div className="profile-rows">
                {(subscriptions.data ?? []).map((s) => (
                  <div className="fcard-row" key={s.id}>
                    <span className="k">{t(`subscriptions.${s.resourceType}` as "subscriptions.project", { ns: "notifications" })}</span>
                    <span className="v">{s.resourceId}</span>
                    <Button variant="ghost" size="sm" disabled={deleteSubscription.isPending} onClick={() => deleteSubscription.mutate(s.id)}>
                      {t("subscriptions.remove", { ns: "notifications" })}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* API token */}
      {!open && (
        <section className="fcard-section">
          <div className="fcard-head">{t("profile.apiToken")}</div>
          <div className="fcard-body">
            <div className="profile-hint" style={{ marginTop: 0, marginBottom: 12 }}>{t("profile.apiTokenHelp")}</div>
            {shownToken !== null && (
              <div className="token-once" role="status">
                <div>
                  {t("profile.tokenOnce")}
                  <code className="token-value">{shownToken}</code>
                </div>
                <div className="login-actions">
                  <Button variant="secondary" size="sm" onClick={() => void navigator.clipboard?.writeText(shownToken).then(() => notify("success", t("actions.copied", { ns: "common" })), () => notify("error", t("actions.copyError", { ns: "common" })))}>{t("actions.copy", { ns: "common" })}</Button>
                  <Button variant="ghost" size="sm" onClick={() => setShownToken(null)}>{t("actions.dismiss", { ns: "common" })}</Button>
                </div>
              </div>
            )}
            <div style={{ marginTop: shownToken !== null ? 12 : 0 }}>
              <Button variant="secondary" loading={rotateToken.isPending} disabled={rotateToken.isPending} onClick={() => void runWithStepUp(() => rotateToken.mutateAsync()).then((t) => setShownToken(t.token)).catch(() => {})}>
                {rotateToken.isPending ? t("profile.generating") : t("profile.generateToken")}
              </Button>
            </div>
          </div>
        </section>
      )}

      {verifyOpen && (
        <Modal labelledBy="verify-email-title" onClose={() => setVerifyOpen(false)} initialFocus="#verify-email-code">
          <form
            className="fmodal"
            onSubmit={(e) => {
              e.preventDefault();
              confirmVerify.mutate(verifyCode.trim(), {
                onSuccess: () => { setVerifyOpen(false); notify("success", t("email.verifiedToast", { ns: "notifications" })); },
              });
            }}
          >
            <div className="fmodal-head">
              <span className="fmodal-glyph" aria-hidden="true"><MailCheck className="icon" /></span>
              <h3 id="verify-email-title" className="fmodal-title">{t("email.modalTitle", { ns: "notifications" })}</h3>
              <button type="button" className="fmodal-x" aria-label={t("actions.close", { ns: "common" })} onClick={() => setVerifyOpen(false)}>
                <X className="icon" aria-hidden="true" />
              </button>
            </div>
            <div className="fmodal-body">
              <p>{t("email.modalBody", { ns: "notifications", email: user?.email ?? "" })}</p>
              <div className="field" style={{ marginTop: 12 }}>
                <label htmlFor="verify-email-code">{t("email.codeLabel", { ns: "notifications" })}</label>
                <input id="verify-email-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={verifyCode} onChange={(e) => setVerifyCode(e.target.value)} placeholder="000000" />
              </div>
            </div>
            <div className="fmodal-foot">
              <Button variant="ghost" onClick={() => setVerifyOpen(false)}>{t("actions.cancel", { ns: "common" })}</Button>
              <Button variant="primary" type="submit" loading={confirmVerify.isPending} disabled={confirmVerify.isPending || verifyCode.trim().length !== 6}>
                {t("email.confirm", { ns: "notifications" })}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Danger zone */}
      {!open && (
        <section className="fcard-section danger">
          <div className="fcard-head">{t("profile.dangerZone")}</div>
          <div className="fcard-body profile-session">
            <div className="grow1 profile-hint" style={{ margin: 0 }}>{t("profile.deleteHelp")}</div>
            <Button
              variant="danger"
              loading={deleteAccount.isPending}
              disabled={deleteAccount.isPending}
              onClick={async () => {
                const label = user?.name ?? t("profile.deleteGuard");
                if (await confirm({
                  title: t("profile.deleteTitle"),
                  body: t("profile.deleteBody"),
                  confirmLabel: t("profile.deleteAccount"),
                  danger: true,
                  requireText: label,
                })) {
                  void runWithStepUp(() => deleteAccount.mutateAsync()).then(() => navigate("/login")).catch(() => {});
                }
              }}
            >
              {deleteAccount.isPending ? t("profile.deleting") : t("profile.deleteAccount")}
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}
