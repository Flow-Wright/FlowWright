import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, Check, ShieldCheck } from "lucide-react";
import { useAuthOptionsQuery, useRegisterMutation } from "../../shared/lib/query";
import { ApiRequestError } from "../../shared/lib/api";
import { RevealInput } from "../../shared/ui/RevealInput";
import { useTranslation } from "react-i18next";
import { MascotImage } from "../../shared/ui/MascotImage";
import "../../styles/auth.css";

/** Coarse 0–4 strength meter (feedback only; the server enforces the 12-char min). */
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

/** Map a registration error to a localized key (the message strings come from the
 * caller so the i18n `t` type stays happy). */
function errorKey(err: unknown): "register.closed" | "register.unavailable" | "register.rateLimited" | "register.invalid" | "register.unreachable" | "raw" | null {
  if (err instanceof ApiRequestError) {
    if (err.status === 403) return "register.closed";
    if (err.status === 409) return err.code === "auth.setupRequired" ? "register.closed" : "register.unavailable";
    if (err.status === 429) return "register.rateLimited";
    if (err.status === 400) return err.message ? "raw" : "register.invalid";
    return "raw";
  }
  return err ? "register.unreachable" : null;
}

/**
 * Self-service registration, shown only when the server reports
 * registration open. A centered single-step form (username, optional unverified
 * email, password + confirm) that creates a local `member`, joins Default, and signs
 * the visitor straight in. Closed on entry → redirect to sign-in; a covered account
 * routes to MFA enrollment. Reuses the onboarding (`fw-setup`) layout and tokens.
 */
export function RegisterPage(): JSX.Element | null {
  const { t } = useTranslation("auth");
  const navigate = useNavigate();
  const authOptions = useAuthOptionsQuery();
  const create = useRegisterMutation();

  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  // Fails closed: once discovery resolves to anything but "open", bounce to login.
  const closed = authOptions.data !== undefined && authOptions.data.registration !== "open";
  useEffect(() => {
    if (closed) navigate("/login", { replace: true });
  }, [closed, navigate]);
  if (authOptions.data === undefined || closed) return null;

  const strength = passwordStrength(password, ["", t("setup.strength.weak"), t("setup.strength.fair"), t("setup.strength.good"), t("setup.strength.strong")]);
  const mismatch = confirm !== "" && password !== confirm;
  const canSubmit = username.trim() !== "" && password.length >= 12 && password === confirm;
  const errKey = errorKey(create.error);
  const submitError = errKey === null ? null : errKey === "raw" ? (create.error as ApiRequestError).message : t(errKey);

  const doSubmit = (): void => {
    if (!canSubmit || create.isPending) return;
    const trimmedEmail = email.trim();
    create.mutate(
      { username: username.trim(), password, ...(trimmedEmail !== "" ? { email: trimmedEmail } : {}) },
      {
        onSuccess: (res) => {
          if (res.status === "enrollment_required") navigate("/profile", { replace: true });
          else navigate("/", { replace: true });
        },
        // A 403 (registration closed between load and submit) drops back to login.
        onError: (err) => { if (err instanceof ApiRequestError && err.status === 403) navigate("/login", { replace: true }); },
      },
    );
  };

  return (
    <div className="fw-setup">
      <div className="fw-setup__stage">
        <div className="fw-setup__mascot-wrap">
          <MascotImage alt={t("mascotAlt")} className="fw-setup__mascot" sizes="128px" />
        </div>

        <div className="fw-setup__card">
          <form onSubmit={(e) => { e.preventDefault(); doSubmit(); }}>
            <h1 className="fw-setup__title">{t("register.title")}</h1>
            <div className="fw-setup__rule" />
            <p className="fw-setup__sub">{t("register.description")}</p>

            <div className="fw-setup__field">
              <label htmlFor="register-username">{t("register.username")}</label>
              <input id="register-username" autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>

            <div className="fw-setup__field">
              <label htmlFor="register-email">{t("register.email")} <span className="opt">— {t("register.optional")}</span></label>
              {/* i18n-ignore -- locale-neutral example address */}
              <input id="register-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
              <p className="fw-setup__hint">{t("register.emailUnverified")}</p>
            </div>

            <div className="fw-setup__field">
              <label htmlFor="register-password">{t("register.password")}</label>
              <RevealInput id="register-password" ariaLabel={t("register.password")} autoComplete="new-password" value={password} onChange={setPassword} placeholder={t("register.passwordPlaceholder")} />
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
              <label htmlFor="register-confirm">{t("register.confirmPassword")}</label>
              <RevealInput id="register-confirm" ariaLabel={t("register.confirmPassword")} autoComplete="new-password" value={confirm} onChange={setConfirm} placeholder={t("register.confirmPlaceholder")} />
              {mismatch && <p className="fw-setup__hint fw-setup__hint--warn">{t("register.passwordMismatch")}</p>}
            </div>

            {submitError && <div className="fw-setup__error" role="alert">{submitError}</div>}

            <button type="submit" className="fw-setup__submit" disabled={!canSubmit || create.isPending}>
              {create.isPending ? t("register.submitting") : t("register.submit")}
              <ArrowRight className="icon" aria-hidden="true" />
            </button>
            <div className="fw-setup__confirm-note">
              <Check className="icon" aria-hidden="true" />
              {t("register.automaticSignIn")}
            </div>
          </form>

          <p className="fw-setup__signin">
            {t("register.haveAccount")}{" "}
            <button type="button" className="fw-login__link" onClick={() => navigate("/login")}>{t("register.signIn")}</button>
          </p>
        </div>

        <div className="fw-setup__foot">
          <ShieldCheck className="icon" aria-hidden="true" />
          {t("register.privacy")}
        </div>
      </div>
    </div>
  );
}
