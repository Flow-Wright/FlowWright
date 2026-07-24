import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { useTranslation } from "react-i18next";
import type { MfaEnrollDto } from "@flowwright/api-contract";
import { useConfirmMfaMutation, useDisableMfaMutation, useEnrollMfaMutation, useMfaStatusQuery, useRegenerateRecoveryCodesMutation } from "../../shared/lib/query";
import { apiErrorMessage } from "../../shared/lib/api";
import { Button } from "../../shared/ui/Button";
import { RevealInput } from "../../shared/ui/RevealInput";
import { useNotificationStore } from "../../shared/lib/notifications";

/** One-time recovery-code panel: shown once after enrollment or regeneration. */
function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }): JSX.Element {
  const { t } = useTranslation(["auth", "common"]);
  const notify = useNotificationStore((s) => s.notify);
  const [saved, setSaved] = useState(false);
  return (
    <div className="token-once" role="status">
      <div>
        <strong>{t("mfa.recoveryTitle")}</strong>
        <p className="profile-hint" style={{ marginTop: 4 }}>{t("mfa.recoveryHelp")}</p>
        <ul className="mfa-codes">{codes.map((c) => <li key={c}><code>{c}</code></li>)}</ul>
      </div>
      <div className="login-actions">
        <Button variant="secondary" size="sm" onClick={() => void navigator.clipboard?.writeText(codes.join("\n")).then(() => notify("success", t("actions.copied", { ns: "common" })), () => notify("error", t("actions.copyError", { ns: "common" })))}>{t("actions.copy", { ns: "common" })}</Button>
        <Button variant="secondary" size="sm" onClick={() => window.print()}>{t("mfa.print")}</Button>
        <label className="mfa-saved"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> {t("mfa.savedConfirm")}</label>
        <Button variant="primary" size="sm" disabled={!saved} onClick={onDone}>{t("actions.done", { ns: "common" })}</Button>
      </div>
    </div>
  );
}

/** MFA enrollment + management. Enroll requires the current password; a
 * TOTP confirms activation and reveals one-time recovery codes; disabling needs the
 * current password plus a live factor. */
export function MfaSection(): JSX.Element | null {
  const { t } = useTranslation(["auth", "common"]);
  const status = useMfaStatusQuery();
  const enroll = useEnrollMfaMutation();
  const confirm = useConfirmMfaMutation();
  const disable = useDisableMfaMutation();
  const regenerate = useRegenerateRecoveryCodesMutation();

  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [enrollData, setEnrollData] = useState<MfaEnrollDto | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [manage, setManage] = useState<null | "disable" | "regenerate">(null);

  useEffect(() => {
    if (enrollData === null) { setQr(null); return; }
    let active = true;
    void QRCode.toDataURL(enrollData.uri, { margin: 1, width: 200 }).then((url) => { if (active) setQr(url); });
    return () => { active = false; };
  }, [enrollData]);

  const reset = (): void => { setPw(""); setCode(""); setEnrollData(null); setCodes(null); setManage(null); enroll.reset(); confirm.reset(); disable.reset(); regenerate.reset(); };

  if (status.isLoading || status.data === undefined) return null;
  const s = status.data;

  return (
    <section className="fcard-section">
      <div className="fcard-head">{t("mfa.sectionTitle")}</div>
      <div className="fcard-body">
        <p className="profile-hint" style={{ marginTop: 0 }}>{t("mfa.sectionHelp")}</p>

        {/* One-time recovery codes take over the section until acknowledged. */}
        {codes !== null ? (
          <RecoveryCodes codes={codes} onDone={() => { reset(); void status.refetch(); }} />
        ) : s.enabled ? (
          <>
            <div className="mfa-status">
              <span className="mfa-badge">{t("mfa.enabled")}</span>
              <span className="profile-hint" style={{ margin: 0 }}>{t("mfa.remainingCodes", { count: s.unusedRecoveryCodes })}</span>
            </div>
            {manage === null ? (
              <div className="profile-actions">
                <Button variant="secondary" onClick={() => setManage("regenerate")}>{t("mfa.regenerate")}</Button>
                {s.canDisable && <Button variant="danger" onClick={() => setManage("disable")}>{t("mfa.disable")}</Button>}
                {!s.canDisable && <span className="profile-hint" style={{ margin: 0 }}>{t("mfa.requiredByPolicy")}</span>}
              </div>
            ) : (
              <form
                className="profile-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (manage === "disable") disable.mutate({ currentPassword: pw, code }, { onSuccess: () => reset() });
                  else regenerate.mutate({ currentPassword: pw, code }, { onSuccess: (r) => setCodes(r.codes) });
                }}
              >
                <div className="profile-stack">
                  <div className="profile-field">
                    <label htmlFor="mfa-mng-pw">{t("profile.currentPassword")}</label>
                    <RevealInput id="mfa-mng-pw" ariaLabel={t("profile.currentPassword")} autoComplete="current-password" value={pw} onChange={setPw} />
                  </div>
                  <div className="profile-field">
                    <label htmlFor="mfa-mng-code">{t("mfa.codeLabel")}</label>
                    <input id="mfa-mng-code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" />
                  </div>
                </div>
                {(disable.error || regenerate.error) && <div className="set-warn" role="alert">{apiErrorMessage(disable.error ?? regenerate.error)}</div>}
                <div className="profile-actions">
                  <Button variant={manage === "disable" ? "danger" : "primary"} type="submit" loading={disable.isPending || regenerate.isPending} disabled={disable.isPending || regenerate.isPending || pw === "" || code === ""}>
                    {manage === "disable" ? t("mfa.disable") : t("mfa.regenerate")}
                  </Button>
                  <Button variant="ghost" type="button" onClick={reset}>{t("actions.cancel", { ns: "common" })}</Button>
                </div>
              </form>
            )}
          </>
        ) : enrollData === null ? (
          // Step 1: re-auth with the current password to begin enrollment.
          <form className="profile-form" onSubmit={(e) => { e.preventDefault(); enroll.mutate(pw, { onSuccess: (d) => { setEnrollData(d); setPw(""); } }); }}>
            <div className="profile-field">
              <label htmlFor="mfa-enroll-pw">{t("profile.currentPassword")}</label>
              <RevealInput id="mfa-enroll-pw" ariaLabel={t("profile.currentPassword")} autoComplete="current-password" value={pw} onChange={setPw} />
            </div>
            {enroll.error && <div className="set-warn" role="alert">{apiErrorMessage(enroll.error)}</div>}
            <div className="profile-actions">
              <Button variant="primary" type="submit" loading={enroll.isPending} disabled={enroll.isPending || pw === ""}>{enroll.isPending ? t("mfa.starting") : t("mfa.enable")}</Button>
            </div>
          </form>
        ) : (
          // Step 2: scan the QR (or enter the key), then confirm with a TOTP.
          <form className="profile-form" onSubmit={(e) => { e.preventDefault(); confirm.mutate(code.trim(), { onSuccess: (r) => setCodes(r.codes) }); }}>
            <div className="mfa-enroll">
              {qr && <img className="mfa-qr" src={qr} alt={t("mfa.qrAlt")} width={200} height={200} />}
              <div>
                <p className="profile-hint" style={{ marginTop: 0 }}>{t("mfa.scanHelp")}</p>
                <div className="mfa-key"><span>{t("mfa.manualKey")}</span><code>{enrollData.secret}</code></div>
              </div>
            </div>
            <div className="profile-field">
              <label htmlFor="mfa-confirm-code">{t("mfa.codeLabel")}</label>
              <input id="mfa-confirm-code" autoFocus inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" />
            </div>
            {confirm.error && <div className="set-warn" role="alert">{apiErrorMessage(confirm.error)}</div>}
            <div className="profile-actions">
              <Button variant="primary" type="submit" loading={confirm.isPending} disabled={confirm.isPending || code.trim() === ""}>{confirm.isPending ? t("mfa.verifying") : t("mfa.verify")}</Button>
              <Button variant="ghost" type="button" onClick={reset}>{t("actions.cancel", { ns: "common" })}</Button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
