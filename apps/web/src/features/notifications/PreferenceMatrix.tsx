/**
 * Category → in-app-mode/email-mode matrix shared by the profile ("my
 * preferences") and the workspace-settings "Notification defaults" sections.
 * Both endpoints speak the same { items } shape; only the fetch/save hooks
 * differ. The email column can be locked (unverified email / channel not
 * configured) for the personal-preferences usage.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NotificationPreferencesDto, PutNotificationPreferencesRequest } from "@flowwright/api-contract";
import { Button } from "../../shared/ui/Button";
import { Select } from "../../shared/ui/Select";

type InAppMode = "default" | "enabled" | "disabled";
type EmailMode = "default" | "immediate" | "digest" | "off";

export function PreferenceMatrix({ data, workspaceId, onSave, saving, emailLocked, onVerify, categories = ["run", "membership"] }: {
  data: NotificationPreferencesDto | undefined;
  /** '' for the user's global preferences; a workspace id for workspace defaults. */
  workspaceId: string;
  onSave: (body: PutNotificationPreferencesRequest) => void;
  saving: boolean;
  /** Why the email column is disabled (personal preferences only), if it is. */
  emailLocked?: "unverified" | "channelDisabled" | undefined;
  /** Shown next to the "unverified" hint to start email verification. */
  onVerify?: () => void;
  /** Categories to show. Operational (instance-wide) only belongs in personal prefs. */
  categories?: readonly ("run" | "membership" | "operational")[];
}): JSX.Element {
  const { t } = useTranslation(["notifications", "common"]);
  const CATEGORIES = categories;
  const [modes, setModes] = useState<Record<string, InAppMode>>({});
  const [emailModes, setEmailModes] = useState<Record<string, EmailMode>>({});
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (data === undefined) return;
    const next: Record<string, InAppMode> = {};
    const nextEmail: Record<string, EmailMode> = {};
    for (const c of CATEGORIES) {
      const item = data.items.find((i) => i.category === c && i.eventType === "");
      next[c] = item?.inAppMode ?? "default";
      nextEmail[c] = item?.emailMode ?? "default";
    }
    setModes(next);
    setEmailModes(nextEmail);
    setDirty(false);
  }, [data]);

  const options = (["default", "enabled", "disabled"] as const).map((m) => ({ value: m, label: t(`modes.${m}`) }));
  const emailOptions = (["default", "immediate", "digest", "off"] as const).map((m) => ({ value: m, label: t(`modes.${m}`) }));

  return (
    <div className="ntf-prefs">
      <div className="fcard-row" aria-hidden="true">
        <span className="k" />
        <span className="v profile-hint">{t("email.inAppColumn")}</span>
        <span className="v profile-hint">{t("email.column")}</span>
      </div>
      {CATEGORIES.map((c) => (
        <div className="fcard-row" key={c}>
          <span className="k">{t(`categories.${c}`)}</span>
          <span className="v">
            <Select
              ariaLabel={t("preferences.modeFor", { category: t(`categories.${c}`) })}
              value={modes[c] ?? "default"}
              onChange={(v) => { setModes((m) => ({ ...m, [c]: v as InAppMode })); setDirty(true); }}
              options={options}
            />
          </span>
          <span className="v">
            <Select
              ariaLabel={t("email.modeFor", { category: t(`categories.${c}`) })}
              value={emailModes[c] ?? "default"}
              onChange={(v) => { setEmailModes((m) => ({ ...m, [c]: v as EmailMode })); setDirty(true); }}
              options={emailOptions}
              disabled={emailLocked !== undefined}
            />
          </span>
        </div>
      ))}
      {emailLocked !== undefined && (
        <p className="profile-hint">
          {t(emailLocked === "unverified" ? "email.unverifiedHint" : "email.channelDisabledHint")}
          {emailLocked === "unverified" && onVerify !== undefined && (
            <>
              {" "}
              <Button variant="ghost" size="sm" onClick={onVerify}>{t("email.verify")}</Button>
            </>
          )}
        </p>
      )}
      <div className="profile-actions">
        <Button
          variant="primary"
          loading={saving}
          disabled={saving || !dirty}
          onClick={() => onSave({ items: CATEGORIES.map((c) => ({ workspaceId, category: c, eventType: "", inAppMode: modes[c] ?? "default", emailMode: emailModes[c] ?? "default" })) })}
        >
          {saving ? t("actions.saving", { ns: "common" }) : t("actions.save", { ns: "common" })}
        </Button>
      </div>
    </div>
  );
}
