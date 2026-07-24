/**
 * App-wide confirmation dialogs. `useConfirm()` returns an async
 * `confirm(opts)` that resolves true/false, replacing `window.confirm` with a
 * styled, focus-trapped dialog. Destructive actions set `danger`; irreversible
 * ones (delete account) set `requireText` for a type-to-confirm guard.
 */
import { createContext, useCallback, useContext, useRef, useState } from "react";
import { Modal } from "./Modal";
import { Button } from "./Button";
import { BeaverBadge } from "./BeaverBadge";
import { useTranslation } from "react-i18next";

export interface ConfirmOptions {
  title: string;
  body?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive: red warning glyph + red confirm button. */
  danger?: boolean;
  /** Consequential-but-reversible (e.g. archive): a neutral info glyph + accent button. */
  info?: boolean;
  /** When set, the confirm button stays disabled until the user types this string. */
  requireText?: string;
}

type ConfirmFn = (opts: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn>(() => Promise.resolve(false));

export function useConfirm(): ConfirmFn {
  return useContext(ConfirmContext);
}

export function ConfirmProvider({ children }: { children: React.ReactNode }): JSX.Element {
  const { t } = useTranslation("common");
  const [opts, setOpts] = useState<ConfirmOptions | null>(null);
  const [typed, setTyped] = useState("");
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const confirm = useCallback<ConfirmFn>((next) => {
    setTyped("");
    setOpts(next);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const settle = (ok: boolean): void => {
    resolver.current?.(ok);
    resolver.current = null;
    setOpts(null);
  };

  const canConfirm = !opts?.requireText || typed === opts.requireText;

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {opts && (
        <Modal labelledBy="confirm-title" onClose={() => settle(false)} initialFocus={opts.requireText ? "[data-confirm-input]" : "[data-confirm-cancel]"}>
          <div className="modal-hero">
            <BeaverBadge tone={opts.danger ? "danger" : "info"} size="inline" />
            <div className="modal-hero-text">
              <h3 id="confirm-title" className="modal-title">{opts.title}</h3>
              {opts.body && <div className="modal-body">{opts.body}</div>}
            </div>
          </div>
          {opts.requireText && (
            <input
              data-confirm-input
              className="modal-input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={t("confirm.typeToConfirm", { value: opts.requireText })}
              aria-label={t("confirm.typeToConfirm", { value: opts.requireText })}
              onKeyDown={(e) => { if (e.key === "Enter" && canConfirm) settle(true); }}
            />
          )}
          <div className="modal-actions">
            <Button variant="secondary" data-confirm-cancel onClick={() => settle(false)}>
              {opts.cancelLabel ?? t("actions.cancel")}
            </Button>
            <Button variant={opts.danger ? "danger" : "primary"} disabled={!canConfirm} onClick={() => settle(true)}>
              {opts.confirmLabel ?? t("actions.confirm")}
            </Button>
          </div>
        </Modal>
      )}
    </ConfirmContext.Provider>
  );
}
