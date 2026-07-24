/**
 * Appearance settings: the per-user theme switcher, plus (admins) the server-wide
 * default theme and an optional lock. The switcher persists per-device in the
 * browser; the admin controls write to the config plane (`PATCH /api/config`) and
 * apply to everyone. When the admin enforces a theme, the per-user switcher locks.
 */
import type { ThemeMode } from "@flowwright/api-contract";
import {
  useConfigQuery,
  useMeQuery,
  useUpdateConfigMutation,
  useUpdateProfileMutation,
} from "../../shared/lib/query";
import { readDeviceTimeZone, resolveTimeZone, setDisplayTimeZone, writeDeviceTimeZone } from "../../i18n/format";
import { can } from "../../shared/lib/permissions";
import { switchTheme, useThemeStore } from "../../shared/lib/theme";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Select } from "../../shared/ui/Select";
import {
  SettingsSubPage,
  CollapsibleSection,
  Field,
  SourceHint,
} from "./widgets";
import type { UiLocale } from "@flowwright/api-contract";
import { useTranslation } from "react-i18next";
import {
  isReleasedUiLocale,
  SELECTABLE_UI_LOCALES,
  UI_LOCALE_MANIFESTS,
} from "../../i18n/locale";
import beaverBadge from "../../assets/brand/mascot-beaver-badge.svg";

/** Preview palettes for the theme swatches (fixed — they show a theme, not the current one). */
type Palette = Record<string, string>;
const DARK_PAL: Palette = {
  app: "#0b1f2a", panel: "#0f2733", rail: "#0a1c27", railLine: "#13303d",
  hair: "#13303d", text: "#f3f7f8", dim: "#6f858f", accent: "#5ba3c2",
  tile: "#0d2532", lime: "#c2f53c", cyan: "#2dd4bf", muted: "#31505f",
  cyanBg: "rgba(45,212,191,.22)", cyanHi: "#7defda",
};
const LIGHT_PAL: Palette = {
  app: "#f4f7f7", panel: "#ffffff", rail: "#ffffff", railLine: "#eef1f2",
  hair: "#f1f4f5", text: "#0e1a1f", dim: "#9aa6b0", accent: "#1d5c7a",
  tile: "#e6eff6", lime: "#4e7d1a", cyan: "#0e8a7d", muted: "#c4cdd3",
  cyanBg: "rgba(14,138,125,.16)", cyanHi: "#4fc9bc",
};

/** A miniature workspace mockup that previews a theme's palette (ported from the design's WsMini). */
function ThemeMini({ palette: p }: { palette: Palette }): JSX.Element {
  return (
    <div style={{ width: "100%", height: "100%", background: p.app, display: "flex" }}>
      <div style={{ width: 27, flex: "none", background: p.rail, borderRight: `1px solid ${p.railLine}`, display: "flex", flexDirection: "column", alignItems: "center", gap: 5, padding: "7px 0" }}>
        <div style={{ width: 13, height: 13, borderRadius: 4, background: p.accent }} />
        <div style={{ width: 11, height: 3, borderRadius: 2, background: p.muted }} />
        <div style={{ width: 11, height: 3, borderRadius: 2, background: p.muted }} />
        <div style={{ width: 11, height: 3, borderRadius: 2, background: p.muted }} />
        <div style={{ flex: 1 }} />
        <img src={beaverBadge} alt="" style={{ width: 16, height: 16, borderRadius: 5 }} />
      </div>
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
        <div style={{ height: 16, flex: "none", display: "flex", alignItems: "center", gap: 4, padding: "0 6px", background: p.rail, borderBottom: `1px solid ${p.hair}` }}>
          <div style={{ width: 24, height: 3, borderRadius: 2, background: p.muted }} />
          <div style={{ flex: 1 }} />
          <span style={{ width: 15, height: 6, borderRadius: 9, background: p.cyanBg }} />
        </div>
        <div style={{ flex: 1, padding: 7, display: "flex", flexDirection: "column", gap: 6, background: p.app }}>
          <div>
            <div style={{ width: "46%", height: 3, borderRadius: 2, background: p.text, opacity: 0.72, marginBottom: 3 }} />
            <div style={{ height: 4, borderRadius: 9, background: p.tile, overflow: "hidden" }}><div style={{ width: "100%", height: "100%", background: p.lime }} /></div>
          </div>
          <div>
            <div style={{ width: "62%", height: 3, borderRadius: 2, background: p.text, opacity: 0.5, marginBottom: 3 }} />
            <div style={{ height: 4, borderRadius: 9, background: p.tile, overflow: "hidden" }}><div style={{ width: "62%", height: "100%", background: `linear-gradient(90deg,${p.cyan},${p.cyanHi},${p.cyan})` }} /></div>
          </div>
          <div>
            <div style={{ width: "38%", height: 3, borderRadius: 2, background: p.dim, marginBottom: 3 }} />
            <div style={{ height: 4, borderRadius: 9, background: p.tile, overflow: "hidden" }}><div style={{ width: "20%", height: "100%", background: p.dim }} /></div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The System card layers a light wedge over the dark preview with a gradient seam. */
function SystemMini(): JSX.Element {
  return (
    <div style={{ position: "relative", width: "100%", height: "100%" }}>
      <div style={{ position: "absolute", inset: 0 }}><ThemeMini palette={DARK_PAL} /></div>
      <div style={{ position: "absolute", inset: 0, clipPath: "polygon(0 0,58% 0,42% 100%,0 100%)" }}><ThemeMini palette={LIGHT_PAL} /></div>
      <div style={{ position: "absolute", inset: 0, clipPath: "polygon(57.3% 0,58.7% 0,42.7% 100%,41.3% 100%)", background: "linear-gradient(180deg,#5ba3c2,#2dd4bf)", opacity: 0.8 }} />
    </div>
  );
}

const CheckBadge = (
  <span className="theme-swatch-badge" aria-hidden="true">
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  </span>
);

export function AppearanceSettings(): JSX.Element {
  const { t } = useTranslation("settings");
  const me = useMeQuery().data;
  const config = useConfigQuery().data;
  const updateConfig = useUpdateConfigMutation();
  const updateProfile = useUpdateProfileMutation();
  const confirm = useConfirm();
  const isAdmin = can(me, "settings:admin");
  const account = me?.authenticated === true && !me.open;
  const storedTimezone = account && me && "timezone" in me ? me.timezone : readDeviceTimeZone();
  const timezoneValue = storedTimezone ? storedTimezone : "auto";
  const serverTimezone = config?.ui?.defaultTimezone ?? null;
  const changeTimezone = (next: string): void => {
    const tz = next === "auto" ? null : next;
    // Persist per-device always (covers logged-out use); mirror to the account when signed in.
    writeDeviceTimeZone(tz);
    setDisplayTimeZone(resolveTimeZone({ account: account ? tz : null, device: tz, server: serverTimezone }));
    if (account) updateProfile.mutate({ timezone: tz });
  };

  // Every admin-facing change confirms first; the per-user theme swatches below stay instant.
  const confirmAndUpdate = (patch: Parameters<typeof updateConfig.mutate>[0]): void =>
    void (async () => {
      if (
        !(await confirm({
          title: t("shared.confirmChangeTitle"),
          body: t("shared.confirmChangeBody"),
        }))
      )
        return;
      updateConfig.mutate(patch);
    })();

  const effectiveMode = useThemeStore((s) => s.effectiveMode);
  const resolved = useThemeStore((s) => s.resolved);
  const locked = useThemeStore((s) => s.locked);
  const themeOptions = [
    { value: "light", label: t("appearance.light") },
    { value: "dark", label: t("appearance.dark") },
    { value: "system", label: t("appearance.systemOs") },
  ];
  const themeSwatches: { value: ThemeMode; label: string }[] = [
    { value: "light", label: t("appearance.light") },
    { value: "dark", label: t("appearance.dark") },
    { value: "system", label: t("appearance.system") },
  ];
  const enforceOptions = [
    { value: "off", label: t("appearance.usersChoose") },
    { value: "on", label: t("appearance.enforcedEveryone") },
  ];
  const localeOptions = SELECTABLE_UI_LOCALES.map((locale) => ({
    value: locale,
    label: UI_LOCALE_MANIFESTS[locale].nativeName,
  }));
  const configuredLocale = isReleasedUiLocale(config?.ui?.defaultLocale)
    ? config.ui.defaultLocale
    : "en";

  return (
    <SettingsSubPage
      title={t("appearance.title")}
      subtitle={t("appearance.subtitle")}
    >
      <section className="set-section">
        <h3>{t("appearance.theme")}</h3>
        <div className="meta">
          {locked ? t("appearance.themeLocked") : t("appearance.themeDevice")}
        </div>
        <div
          className="theme-swatches"
          role="radiogroup"
          aria-label={t("appearance.theme")}
        >
          {themeSwatches.map((theme) => (
            <button
              key={theme.value}
              type="button"
              role="radio"
              aria-checked={effectiveMode === theme.value}
              className={`theme-swatch ${
                effectiveMode === theme.value ? "active" : ""
              }`}
              disabled={locked}
              onClick={(e) =>
                switchTheme(theme.value, { x: e.clientX, y: e.clientY })
              }
            >
              <span className="theme-swatch-prev" aria-hidden="true">
                {theme.value === "light" && <ThemeMini palette={LIGHT_PAL} />}
                {theme.value === "dark" && <ThemeMini palette={DARK_PAL} />}
                {theme.value === "system" && <SystemMini />}
              </span>
              <span className="theme-swatch-label">{theme.label}</span>
              {effectiveMode === theme.value && CheckBadge}
            </button>
          ))}
        </div>
        <Field label={t("appearance.currentlyShowing")}>
          <span className="badge">
            {resolved === "light"
              ? t("appearance.light")
              : t("appearance.dark")}
          </span>
        </Field>
      </section>

      <section className="set-section">
        <h3>{t("appearance.timezone")}</h3>
        <div className="meta">{account ? t("appearance.timezoneAccountHint") : t("appearance.timezoneDeviceHint")}</div>
        <div className="token-form" style={{ maxWidth: 320, margin: 0 }}>
          <Select
            ariaLabel={t("appearance.timezone")}
            searchable
            value={timezoneValue}
            onChange={changeTimezone}
            disabled={updateProfile.isPending}
            options={[
              { value: "auto", label: t("appearance.timezoneAuto") },
              ...Intl.supportedValuesOf("timeZone").map((z) => ({ value: z })),
            ]}
          />
        </div>
      </section>

      {isAdmin && config !== undefined && (
        <CollapsibleSection title={t("appearance.defaultThemeTitle")}>
          <div className="meta">
            {t("appearance.defaultThemeHelp")}
            {config.sources?.theme === "file" &&
              ` ${t("appearance.fileSource")}`}{" "}
            <SourceHint source={config.sources?.theme} />
          </div>
          <Field label={t("appearance.defaultTheme")}>
            <div className="token-form" style={{ maxWidth: 240, margin: 0 }}>
              <Select
                ariaLabel={t("appearance.defaultTheme")}
                options={themeOptions}
                value={config.ui?.defaultTheme ?? "dark"}
                onChange={(v) =>
                  confirmAndUpdate({ ui: { defaultTheme: v as ThemeMode } })
                }
                disabled={updateConfig.isPending}
              />
            </div>
          </Field>
          <Field label={t("appearance.perUserOverride")}>
            <div className="token-form" style={{ maxWidth: 240, margin: 0 }}>
              <Select
                ariaLabel={t("appearance.enforceTheme")}
                options={enforceOptions}
                value={config.ui?.enforceTheme === true ? "on" : "off"}
                onChange={(v) =>
                  confirmAndUpdate({ ui: { enforceTheme: v === "on" } })
                }
                disabled={updateConfig.isPending}
              />
            </div>
          </Field>
        </CollapsibleSection>
      )}
      {isAdmin && config !== undefined && (
        <CollapsibleSection title={t("appearance.defaultLanguage")}>
          <div className="meta">
            {t("appearance.defaultLanguageHelp")}
            {config.sources?.defaultLocale === "file" &&
              ` ${t("appearance.fileSource")}`}
          </div>
          <Field label={t("appearance.defaultLanguage")}>
            <div className="token-form" style={{ maxWidth: 240, margin: 0 }}>
              <Select
                ariaLabel={t("appearance.defaultLanguage")}
                options={localeOptions}
                value={configuredLocale}
                onChange={(value) =>
                  confirmAndUpdate({
                    ui: { defaultLocale: value as UiLocale },
                  })
                }
                disabled={updateConfig.isPending}
              />
            </div>
          </Field>
        </CollapsibleSection>
      )}
      {isAdmin && config !== undefined && (
        <CollapsibleSection title={t("appearance.defaultTimezone")}>
          <div className="meta">
            {t("appearance.defaultTimezoneHelp")}
            {config.sources?.defaultTimezone === "file" &&
              ` ${t("appearance.fileSource")}`}{" "}
            <SourceHint source={config.sources?.defaultTimezone} />
          </div>
          <Field label={t("appearance.defaultTimezone")}>
            <div className="token-form" style={{ maxWidth: 320, margin: 0 }}>
              <Select
                ariaLabel={t("appearance.defaultTimezone")}
                searchable
                value={serverTimezone ?? "auto"}
                onChange={(value) =>
                  confirmAndUpdate({
                    ui: { defaultTimezone: value === "auto" ? null : value },
                  })
                }
                disabled={updateConfig.isPending}
                options={[
                  { value: "auto", label: t("appearance.timezoneAuto") },
                  ...Intl.supportedValuesOf("timeZone").map((z) => ({ value: z })),
                ]}
              />
            </div>
          </Field>
        </CollapsibleSection>
      )}
    </SettingsSubPage>
  );
}
