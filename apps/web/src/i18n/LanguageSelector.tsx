import type { UiLocale } from "@flowwright/api-contract";
import { Globe } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useMeQuery, useUpdateProfileMutation } from "../shared/lib/query";
import { Select } from "../shared/ui/Select";
import { switchLanguage } from ".";
import { browserLocale, isReleasedUiLocale, readDeviceLocale, resolveLocale, SELECTABLE_UI_LOCALES, UI_LOCALE_MANIFESTS, writeDeviceLocale } from "./locale";

export function LanguageSelector({ compact = false }: { compact?: boolean }): JSX.Element {
  const { t, i18n } = useTranslation("common");
  const me = useMeQuery().data;
  const update = useUpdateProfileMutation();
  const account = me?.authenticated === true && !me.open;
  const stored = account && me && "locale" in me ? me.locale : readDeviceLocale();
  const value = isReleasedUiLocale(stored) ? stored : "auto";
  const options = [{ value: "auto", label: t("language.browserDefault") }, ...SELECTABLE_UI_LOCALES.map((item) => ({ value: item, label: UI_LOCALE_MANIFESTS[item].nativeName }))];
  const change = (next: string): void => {
    const locale = next === "auto" ? null : (next as UiLocale);
    writeDeviceLocale(locale);
    switchLanguage(resolveLocale({ device: locale, browser: browserLocale() }));
    if (account) update.mutate({ locale });
  };
  // Two-letter badge for the compact control (auto → the resolved language).
  const code = (value === "auto" ? (i18n.resolvedLanguage ?? i18n.language) : value).slice(0, 2).toUpperCase();
  return (
    <div className={compact ? "language-picker compact" : "language-picker"}>
      {!compact && <label>{t("language.label")}</label>}
      {compact ? (
        // A globe + locale code with the app's own styled menu — compact and
        // consistent across browsers, unlike a wide native-looking dropdown.
        <Select ariaLabel={t("language.label")} options={options} value={value} onChange={change} disabled={update.isPending} icon={<Globe className="icon" aria-hidden="true" />} compactValue={code} />
      ) : (
        <Select ariaLabel={t("language.label")} options={options} value={value} onChange={change} disabled={update.isPending} />
      )}
      {!compact && <span className="meta">{account ? t("language.accountHint") : t("language.deviceHint")}</span>}
    </div>
  );
}
