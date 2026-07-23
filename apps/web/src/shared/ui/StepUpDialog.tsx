/**
 * Step-up re-verification. When a sensitive mutation returns
 * `auth.mfaStepUpRequired`, `runWithStepUp` opens a factor dialog, verifies it,
 * then retries the mutation exactly once. Password-only accounts never see this —
 * the server only demands step-up from enrolled callers.
 */
import { createContext, useCallback, useContext, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal } from "./Modal";
import { Button } from "./Button";
import { BeaverBadge } from "./BeaverBadge";
import { api, apiErrorMessage, isMfaStepUpRequired } from "../lib/api";

interface StepUpApi {
  /** Run `fn`; on a step-up challenge, verify a factor and retry once. */
  runWithStepUp: <T>(fn: () => Promise<T>) => Promise<T>;
}

const StepUpContext = createContext<StepUpApi>({ runWithStepUp: (fn) => fn() });

export function useStepUp(): StepUpApi {
  return useContext(StepUpContext);
}

export function StepUpProvider({ children }: { children: React.ReactNode }): JSX.Element {
  const { t } = useTranslation(["auth", "common"]);
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const prompt = useCallback((): Promise<boolean> => {
    setCode(""); setRecovery(false); setError(null); setOpen(true);
    return new Promise<boolean>((resolve) => { resolver.current = resolve; });
  }, []);

  const settle = (ok: boolean): void => { resolver.current?.(ok); resolver.current = null; setOpen(false); setBusy(false); };

  const verify = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await api.mfaStepUp(code.trim());
      settle(true);
    } catch (e) {
      setBusy(false);
      setError(apiErrorMessage(e));
    }
  };

  const runWithStepUp = useCallback<StepUpApi["runWithStepUp"]>(async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (!isMfaStepUpRequired(e)) throw e;
      const ok = await prompt();
      if (!ok) throw e;
      return await fn();
    }
  }, [prompt]);

  return (
    <StepUpContext.Provider value={{ runWithStepUp }}>
      {children}
      {open && (
        <Modal labelledBy="stepup-title" onClose={() => settle(false)} initialFocus="[data-stepup-code]">
          <div className="modal-hero">
            <BeaverBadge tone="info" size="inline" />
            <div className="modal-hero-text">
              <h3 id="stepup-title" className="modal-title">{t("mfa.stepUpTitle")}</h3>
              <div className="modal-body">{recovery ? t("mfa.recoveryPrompt") : t("mfa.stepUpPrompt")}</div>
            </div>
          </div>
          <input
            data-stepup-code
            className="modal-input"
            inputMode={recovery ? "text" : "numeric"}
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={recovery ? "XXXX-XXXX-…" : "000000"}
            aria-label={recovery ? t("mfa.recoveryLabel") : t("mfa.codeLabel")}
            onKeyDown={(e) => { if (e.key === "Enter" && code.trim() !== "" && !busy) void verify(); }}
          />
          {error && <div className="set-warn" role="alert">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="fw-login__link" onClick={() => { setRecovery((v) => !v); setCode(""); setError(null); }}>
              {recovery ? t("mfa.useAuthenticator") : t("mfa.useRecovery")}
            </button>
            <Button variant="secondary" onClick={() => settle(false)}>{t("actions.cancel", { ns: "common" })}</Button>
            <Button variant="primary" disabled={busy || code.trim() === ""} onClick={() => void verify()}>
              {busy ? t("mfa.verifying") : t("mfa.verify")}
            </Button>
          </div>
        </Modal>
      )}
    </StepUpContext.Provider>
  );
}
