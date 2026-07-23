import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, Check, KeyRound } from "lucide-react";
import { useAuthOptionsQuery, useLoginMutation, useMfaCompleteMutation } from "../../shared/lib/query";
import { api, ApiRequestError } from "../../shared/lib/api";
import { RevealInput } from "../../shared/ui/RevealInput";
import { useTranslation } from "react-i18next";
import { MascotImage } from "../../shared/ui/MascotImage";
import { GithubMark } from "../../shared/ui/BrandMarks";
import "../../styles/auth.css";

// The mascot hop uses anticipation squash → stretch at the
// apex → landing squash → settle, with a ground shadow that shrinks/fades while
// it's airborne ("hopShadow"). On hover it settles into a gentle "nudge" pulse.
// A custom cubic-bezier keeps the hop responsive without snapping.

/**
 * Login uses a split-panel screen with a brand/mascot panel on the left and the live sign-in
 * form on the right, themed light/dark via `data-theme`. The mockup's GitHub and
 * SSO providers are shown but **disabled** — the backend has no OAuth/SSO yet, so
 * they carry a "Soon" badge and don't submit. (The mockup's "Forgot?"/"Create an
 * account action appears only when self-service registration is enabled. The
 * single identifier field accepts a username *or* an email (the server's `name`
 * field tries both), so it's labelled "Username or email".
 */
export function LoginPage(): JSX.Element {
  const { t } = useTranslation("auth");
  const navigate = useNavigate();
  const login = useLoginMutation();
  const complete = useMfaCompleteMutation();
  // Self-service registration is opt-in and fails closed — the action only
  // appears when discovery reports it open.
  const authOptions = useAuthOptionsQuery();
  const registrationOpen = authOptions.data?.registration === "open";
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  // Second-factor state. `factor` switches the card to the code step.
  const [factor, setFactor] = useState(false);
  const [code, setCode] = useState("");
  const [recoveryMode, setRecoveryMode] = useState(false);

  // Restore the second-factor screen after a refresh if a live challenge cookie
  // exists; expiry falls back to the credentials screen.
  useEffect(() => {
    let active = true;
    void api.mfaChallengePending().then((r) => { if (active && r.pending) setFactor(true); }).catch(() => {});
    return () => { active = false; };
  }, []);

  // Land on the Workspace Hub after sign-in; it forwards single-workspace users
  // straight into their workspace and shows the picker (+ resume shortcut) otherwise.
  const afterAuth = (forcePasswordChange?: boolean): void => { void navigate(forcePasswordChange ? "/profile" : "/home"); };

  const submitCredentials = (): void => {
    login.mutate({ name, password }, {
      onSuccess: (res) => {
        if (res.status === "mfa_required") { setFactor(true); setCode(""); }
        else if (res.status === "enrollment_required") navigate("/profile");
        else afterAuth(res.me.forcePasswordChange);
      },
    });
  };

  const submitFactor = (): void => {
    complete.mutate(code.trim(), { onSuccess: (me) => afterAuth(me.forcePasswordChange) });
  };

  const backToCredentials = (): void => { setFactor(false); setCode(""); setRecoveryMode(false); complete.reset(); };

  const loginError =
    login.error instanceof ApiRequestError
      ? login.error.status === 401
        ? t("login.incorrect")
        : login.error.message
      : login.error
        ? t("login.unreachable")
        : null;
  const factorError = complete.error ? (complete.error instanceof ApiRequestError && complete.error.status === 401 ? t("mfa.invalidCode") : t("login.unreachable")) : null;

  return (
    <div className="fw-login">
      {/* brand / mascot panel — the wordmark now lives in the shared public top bar */}
      <div className="fw-login__brand" aria-hidden="true">
        <div className="fw-login__hero">
          <div className="fw-login__mascot-wrap">
            <MascotImage
              alt={t("mascotAlt")}
              className="fw-login__mascot"
              sizes="186px"
              style={{ transformOrigin: "50% 100%" }}
            />
            <div className="fw-login__mascot-shadow" />
          </div>
          <div className="fw-login__headline">{t("login.headline")}</div>
          <p className="fw-login__pitch">{t("login.pitch")}</p>
        </div>

        <ul className="fw-login__features">
          <li><span className="fw-login__check"><Check aria-hidden="true" /></span>{t("login.featureCode")}</li>
          <li><span className="fw-login__check"><Check aria-hidden="true" /></span>{t("login.featureAnywhere")}</li>
          <li><span className="fw-login__check"><Check aria-hidden="true" /></span>{t("login.featureOperations")}</li>
        </ul>
      </div>

      {/* sign-in panel */}
      <div className="fw-login__form">
        <div className="fw-login__glow" aria-hidden="true" />

        <div className="fw-login__mobile-brand" aria-hidden="true">
          <div className="fw-login__mobile-mascot-wrap">
            <MascotImage
              alt=""
              className="fw-login__mobile-mascot"
              sizes="114px"
              style={{ transformOrigin: "50% 100%" }}
            />
            <div className="fw-login__mobile-shadow" />
          </div>
        </div>

        <div className="fw-login__stage">
          {factor ? (
            <form
              className="fw-login__card"
              onSubmit={(event) => { event.preventDefault(); submitFactor(); }}
            >
              <h1 className="fw-login__title">{t("mfa.title")}</h1>
              <div className="fw-login__rule" />
              <p className="fw-login__sub">{recoveryMode ? t("mfa.recoveryPrompt") : t("mfa.prompt")}</p>

              <div className="fw-login__field">
                <label htmlFor="mfa-code">{recoveryMode ? t("mfa.recoveryLabel") : t("mfa.codeLabel")}</label>
                <input
                  id="mfa-code"
                  autoFocus
                  inputMode={recoveryMode ? "text" : "numeric"}
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder={recoveryMode ? "XXXX-XXXX-…" : "000000"}
                  aria-describedby={factorError ? "mfa-error" : undefined}
                />
              </div>

              {factorError && (
                <div className="fw-login__error" role="alert" id="mfa-error">{factorError}</div>
              )}

              <button type="submit" className="fw-login__submit" disabled={complete.isPending || code.trim() === ""}>
                {complete.isPending ? t("mfa.verifying") : t("mfa.verify")}
                <ArrowRight className="icon" aria-hidden="true" />
              </button>

              <div className="fw-login__mfa-actions">
                <button type="button" className="fw-login__link" onClick={() => { setRecoveryMode((v) => !v); setCode(""); complete.reset(); }}>
                  {recoveryMode ? t("mfa.useAuthenticator") : t("mfa.useRecovery")}
                </button>
                <button type="button" className="fw-login__link" onClick={backToCredentials}>{t("mfa.back")}</button>
              </div>
            </form>
          ) : (
          <form
            className="fw-login__card"
            onSubmit={(event) => { event.preventDefault(); submitCredentials(); }}
          >
            <h1 className="fw-login__title">{t("login.title")}</h1>
            <div className="fw-login__rule" />
            <p className="fw-login__sub">{t("login.subtitle")}</p>

            {/* Provider sign-in — present but disabled until the backend supports OAuth/SSO. */}
            <div className="fw-login__providers">
              <button type="button" className="fw-login__provider fw-login__provider--github" disabled title={t("login.comingSoon")}>
                <GithubMark className="fw-login__provider-logo" />
                {t("login.github")}
                <span className="fw-login__soon">{t("login.soon")}</span>
              </button>
              <button type="button" className="fw-login__provider" disabled title={t("login.comingSoon")}>
                <KeyRound className="fw-login__provider-logo icon" aria-hidden="true" />
                {t("login.sso")}
                <span className="fw-login__soon">{t("login.soon")}</span>
              </button>
            </div>

            <div className="fw-login__or"><span>{t("login.orEmail")}</span></div>

            <div className="fw-login__field">
              <label htmlFor="login-name">{t("login.identifier")}</label>
              <input
                id="login-name"
                autoFocus
                autoComplete="username"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>

            <div className="fw-login__field">
              <label htmlFor="login-password">{t("login.password")}</label>
              <RevealInput
                id="login-password"
                ariaLabel={t("login.password")}
                autoComplete="current-password"
                value={password}
                onChange={setPassword}
                placeholder="••••••••••••"
              />
            </div>

            {loginError && (
              <div className="fw-login__error" role="alert">
                {loginError}
              </div>
            )}

            <button type="submit" className="fw-login__submit" disabled={login.isPending}>
              {login.isPending ? t("login.submitting") : t("login.submit")}
              <ArrowRight className="icon" aria-hidden="true" />
            </button>

            {registrationOpen && (
              <p className="fw-login__signup">
                {t("login.noAccount")}{" "}
                <button type="button" className="fw-login__link" onClick={() => navigate("/register")}>{t("login.createAccount")}</button>
              </p>
            )}
          </form>
          )}
        </div>

        <div className="fw-login__foot">
          <a href="https://flowwright.dev" target="_blank" rel="noreferrer">
            {t("login.website")}
          </a>
          <span aria-hidden="true">·</span>
          {/* i18n-ignore -- product name */}
          <a href="https://github.com/Flow-Wright/FlowWright" target="_blank" rel="noreferrer">
            {/* i18n-ignore -- product name */}
            GitHub
          </a>
          <span aria-hidden="true">·</span>
          <a href="https://flowwright.dev/docs" target="_blank" rel="noreferrer">
            {t("login.documentation")}
          </a>
        </div>
      </div>
    </div>
  );
}
