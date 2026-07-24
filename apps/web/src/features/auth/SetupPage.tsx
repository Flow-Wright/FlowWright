import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, Check, ShieldCheck } from "lucide-react";
import { MascotImage } from "../../shared/ui/MascotImage";
import { useSetupMutation, useVerifySetupMutation } from "../../shared/lib/query";
import { ApiRequestError } from "../../shared/lib/api";
import { RevealInput } from "../../shared/ui/RevealInput";
import { useTranslation } from "react-i18next";

/** A coarse 0–4 password-strength score for the meter. Not a policy gate (the server
 * enforces the 12-char minimum) — just feedback while typing. */
function passwordStrength(pw: string, labels: string[]): { score: number; label: string } {
  if (pw === "") return { score: 0, label: "" };
  let s = 0;
  if (pw.length >= 12) s += 1;
  if (pw.length >= 16) s += 1;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) s += 1;
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) s += 1;
  s = Math.min(4, Math.max(1, s));
  return { score: s, label: labels[s] ?? "" };
}

function errorText(err: unknown, incorrectMsg: string, alreadyCompleteMsg: string, unreachableMsg: string): string | null {
  if (err instanceof ApiRequestError) {
    if (err.status === 401) return incorrectMsg;
    if (err.status === 409) return err.message || alreadyCompleteMsg;
    return err.message;
  }
  return err ? unreachableMsg : null;
}

/**
 * First-run onboarding wizard — shown on an untouched instance (the SPA routes here
 * when `/api/me` reports `setupRequired`). A centered two-step flow that claims the
 * auto-created bootstrap admin: step 1 verifies the temporary password (from the
 * server logs or `cat <dataDir>/initial-admin-password`), step 2 sets the real
 * username, optional email, and password — landing signed in. The shared login
 * tokens provide light and dark themes.
 */
export function SetupPage(): JSX.Element {
  const { t } = useTranslation("auth");
  const navigate = useNavigate();
  const verify = useVerifySetupMutation();
  const setup = useSetupMutation();

  const [step, setStep] = useState<1 | 2>(1);
  const [tempPassword, setTempPassword] = useState("");
  const [username, setUsername] = useState("admin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  const strength = passwordStrength(password, ["", t("setup.strength.weak"), t("setup.strength.fair"), t("setup.strength.good"), t("setup.strength.strong")]);
  const mismatch = confirm !== "" && password !== confirm;
  const canFinish = username.trim() !== "" && password.length >= 12 && password === confirm;

  // A wrong temp password can only surface at step 1 (verify) or, defensively, at the
  // final call — either way, send the operator back to step 1 with the message.
  const verifyError = errorText(verify.error, t("setup.incorrect"), t("setup.alreadyComplete"), t("setup.unreachable"));
  const finishError = errorText(setup.error, t("setup.incorrect"), t("setup.alreadyComplete"), t("setup.unreachable"));

  const doVerify = (): void => {
    if (tempPassword === "" || verify.isPending) return;
    verify.mutate(tempPassword, { onSuccess: () => setStep(2) });
  };

  const doFinish = (): void => {
    if (!canFinish || setup.isPending) return;
    const trimmedEmail = email.trim();
    setup.mutate(
      { tempPassword, username: username.trim(), password, ...(trimmedEmail !== "" ? { email: trimmedEmail } : {}) },
      {
        // Land the freshly-claimed admin on the optional getting-started wizard
        // (non-blocking; it self-redirects non-admins and can be skipped entirely).
        onSuccess: () => navigate("/getting-started", { replace: true }),
        onError: (err) => { if (err instanceof ApiRequestError && err.status === 401) setStep(1); },
      },
    );
  };

  return (
    <div className="fw-setup">
      <div className="fw-setup__stage">
        <div className="fw-setup__mascot-wrap">
          <MascotImage alt={t("mascotAlt")} className="fw-setup__mascot" sizes="160px" />
        </div>

        <div className="fw-setup__card">
          <div className="fw-setup__eyebrow">{t("setup.progress", { step })}</div>

          {/* stepper */}
          <ol className="fw-setup__steps" aria-hidden="true">
            <li className="fw-setup__step">
              <span className={`fw-setup__dot ${step > 1 ? "is-done" : "is-active"}`}>
                {step > 1 ? <Check className="icon" /> : "1"}
              </span>
              <span className="fw-setup__step-label">{t("setup.verify")}</span>
            </li>
            <li className={`fw-setup__connector ${step > 1 ? "is-done" : ""}`} />
            <li className="fw-setup__step">
              <span className={`fw-setup__dot ${step === 2 ? "is-active" : "is-idle"}`}>2</span>
              <span className="fw-setup__step-label">{t("setup.account")}</span>
            </li>
          </ol>

          {step === 1 ? (
            <form
              onSubmit={(e) => { e.preventDefault(); doVerify(); }}
            >
              <h1 className="fw-setup__title">{t("setup.claimTitle")}</h1>
              <div className="fw-setup__rule" />
              <p className="fw-setup__sub">{t("setup.claimDescription")}</p>

              {/* terminal hint — where to find the temp password */}
              <div className="fw-setup__term">
                <div className="fw-setup__term-head">
                  <span className="fw-setup__tl fw-setup__tl--r" />
                  <span className="fw-setup__tl fw-setup__tl--y" />
                  <span className="fw-setup__tl fw-setup__tl--g" />
                  <span className="fw-setup__term-title">{t("setup.serverStartup")}</span>
                </div>
                <div className="fw-setup__term-body">
                  {/* i18n-ignore -- literal shell command */}
                  <div className="fw-setup__term-cmd"><span className="fw-setup__term-prompt">$</span> cat &lt;dataDir&gt;/initial-admin-password</div>
                  <div className="fw-setup__term-out">{t("setup.printedPassword")}<span className="fw-setup__caret" /></div>
                </div>
              </div>

              <div className="fw-setup__field">
                <label htmlFor="setup-temp">{t("setup.setupPassword")}</label>
                <RevealInput
                  id="setup-temp"
                  ariaLabel={t("setup.setupPassword")}
                  autoComplete="off"
                  autoFocus
                  value={tempPassword}
                  onChange={setTempPassword}
                  placeholder={t("setup.temporaryPassword")}
                />
                <p className="fw-setup__hint">{t("setup.passwordHint")}</p>
              </div>

              {verifyError && <div className="fw-setup__error" role="alert">{verifyError}</div>}

              <button type="submit" className="fw-setup__submit" disabled={tempPassword === "" || verify.isPending}>
                {verify.isPending ? t("setup.verifying") : t("setup.verifyContinue")}
                <ArrowRight className="icon" aria-hidden="true" />
              </button>
            </form>
          ) : (
            <form
              onSubmit={(e) => { e.preventDefault(); doFinish(); }}
            >
              <h1 className="fw-setup__title">{t("setup.createTitle")}</h1>
              <div className="fw-setup__rule" />
              <p className="fw-setup__sub">{t("setup.createDescription")}</p>

              <div className="fw-setup__field">
                <label htmlFor="setup-username">{t("setup.username")}</label>
                <input id="setup-username" autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} />
              </div>

              <div className="fw-setup__field">
                <label htmlFor="setup-email">{t("setup.email")} <span className="opt">— {t("setup.optional")}</span></label>
                {/* i18n-ignore -- locale-neutral example address */}
                <input id="setup-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
              </div>

              <div className="fw-setup__field">
                <label htmlFor="setup-password">{t("setup.password")}</label>
                <RevealInput id="setup-password" ariaLabel={t("setup.password")} autoComplete="new-password" value={password} onChange={setPassword} placeholder={t("setup.passwordPlaceholder")} />
                {password !== "" && (
                  <div className="fw-setup__meter" aria-hidden="true">
                    <div className="fw-setup__meter-track" data-score={strength.score}>
                      {[0, 1, 2, 3].map((i) => (
                        <span key={i} className={i < strength.score ? "is-on" : ""} />
                      ))}
                    </div>
                    <span className="fw-setup__meter-label" data-score={strength.score}>{strength.label}</span>
                  </div>
                )}
              </div>

              <div className="fw-setup__field">
                <label htmlFor="setup-confirm">{t("setup.confirmPassword")}</label>
                <RevealInput id="setup-confirm" ariaLabel={t("setup.confirmPassword")} autoComplete="new-password" value={confirm} onChange={setConfirm} placeholder={t("setup.confirmPlaceholder")} />
                {mismatch && <p className="fw-setup__hint fw-setup__hint--warn">{t("setup.passwordMismatch")}</p>}
              </div>

              {finishError && <div className="fw-setup__error" role="alert">{finishError}</div>}

              <button type="submit" className="fw-setup__submit" disabled={!canFinish || setup.isPending}>
                {setup.isPending ? t("setup.finishing") : t("setup.finish")}
                <ArrowRight className="icon" aria-hidden="true" />
              </button>
              <div className="fw-setup__confirm-note">
                <Check className="icon" aria-hidden="true" />
                {t("setup.automaticSignIn")}
              </div>
            </form>
          )}
        </div>

        {step === 1 && (
          <div className="fw-setup__foot">
            <ShieldCheck className="icon" aria-hidden="true" />
            {t("setup.privacy")}
          </div>
        )}
      </div>
    </div>
  );
}
