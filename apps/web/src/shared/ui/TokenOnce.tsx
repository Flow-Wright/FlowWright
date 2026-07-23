/**
 * A "shown once" secret card: an intro line, one or more labelled secret values,
 * and Copy/Dismiss actions. Used for issued API tokens, temporary passwords, and
 * worker enrollment tokens — anything the server returns exactly once.
 */
import { Fragment, type ReactNode } from "react";
import { Button } from "./Button";
import { useTranslation } from "react-i18next";

export function TokenOnce({
  intro,
  secrets,
  copyValue,
  onDismiss,
}: {
  intro: ReactNode;
  secrets: { label: string; value: string }[];
  /** Value the Copy button writes to the clipboard (the primary secret). */
  copyValue: string;
  onDismiss: () => void;
}): JSX.Element {
  const { t } = useTranslation("common");
  return (
    <div className="token-once" role="status">
      <div>
        {intro}
        {secrets.map((s) => (
          <Fragment key={s.label}>
            <span className="proj-sub">{s.label}</span>
            <code className="token-value">{s.value}</code>
          </Fragment>
        ))}
      </div>
      <div className="login-actions">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void navigator.clipboard?.writeText(copyValue)}
        >
          {t("actions.copy")}
        </Button>
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          {t("actions.dismiss")}
        </Button>
      </div>
    </div>
  );
}
