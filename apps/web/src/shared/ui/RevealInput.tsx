/**
 * A masked text input with an eye toggle to reveal what you're typing before
 * saving. This reveals the *value being entered* (the user already knows it) —
 * it is not a "reveal stored secret" feature, which the credential model
 * deliberately omits.
 */
import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { useTranslation } from "react-i18next";

export function RevealInput({
  value,
  onChange,
  ariaLabel,
  placeholder,
  autoFocus,
  id,
  name,
  autoComplete = "new-password",
}: {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  autoFocus?: boolean;
  id?: string;
  name?: string;
  /** Defaults to `new-password`; pass `current-password` for sign-in fields. */
  autoComplete?: string;
}): JSX.Element {
  const [show, setShow] = useState(false);
  const { t } = useTranslation("common");
  return (
    <div className="reveal-input">
      <input
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={ariaLabel}
        autoComplete={autoComplete}
        spellCheck={false}
        {...(id !== undefined ? { id } : {})}
        {...(name !== undefined ? { name } : {})}
        {...(placeholder !== undefined ? { placeholder } : {})}
        {...(autoFocus ? { autoFocus: true } : {})}
      />
      <button
        type="button"
        className="reveal-btn"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? t("accessibility.hideValue", { label: ariaLabel }) : t("accessibility.showValue", { label: ariaLabel })}
        aria-pressed={show}
        title={show ? t("accessibility.hideValue", { label: ariaLabel }) : t("accessibility.showValue", { label: ariaLabel })}
        tabIndex={-1}
      >
        {show ? <EyeOff className="icon" aria-hidden="true" /> : <Eye className="icon" aria-hidden="true" />}
      </button>
    </div>
  );
}
