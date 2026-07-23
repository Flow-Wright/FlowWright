/**
 * Shared building blocks for the Settings area: a section wrapper and the
 * label/value + yes-no field widgets the section pages render facts with.
 */
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";

/** A settings section, rendered inline below the glance cards (the active card is
 * the heading/affordance, so there's no back link). */
export function SettingsSubPage({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="settings-subpage">
      <h3 className="settings-section-title">{title}</h3>
      {subtitle !== undefined && <div className="meta">{subtitle}</div>}
      {children}
    </div>
  );
}

/** A `set-section` that collapses behind a native `<details>` disclosure — for
 * admin-only, space-heavy sections that are rarely tuned. Collapsed by default. */
export function CollapsibleSection({
  title,
  subtitle,
  defaultOpen = false,
  children,
}: {
  title: string;
  subtitle?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <details className="set-section set-collapse" open={defaultOpen}>
      <summary className="set-collapse-head">
        <span className="set-collapse-title">{title}</span>
        <ChevronDown className="icon set-caret" aria-hidden="true" />
      </summary>
      {subtitle !== undefined && <div className="meta">{subtitle}</div>}
      {children}
    </details>
  );
}

export function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="set-field">
      <span className="set-label">{label}</span>
      <span className="set-value">{children}</span>
    </div>
  );
}

export function Yes({
  on,
  yes,
  no,
}: {
  on: boolean;
  yes?: string;
  no?: string;
}): JSX.Element {
  const { t } = useTranslation("settings");
  return (
    <span className={`badge ${on ? "ok" : ""}`}>
      {on ? yes ?? t("shared.yes") : no ?? t("shared.no")}
    </span>
  );
}

/** Provenance hint for config-as-code: when a value is set in the config file, a
 * UI edit takes effect live but reverts to the file value on the next reload. */
export function SourceHint({
  source,
}: {
  source: "file" | "ui" | "env" | undefined;
}): JSX.Element | null {
  const { t } = useTranslation("settings");
  if (source !== "file") return null;
  return (
    <span className="set-env" title={t("shared.fileManagedTitle")}>
      {t("shared.managedByFile")}
    </span>
  );
}
