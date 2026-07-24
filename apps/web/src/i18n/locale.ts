import { SUPPORTED_UI_LOCALES, type UiLocale } from "@flowwright/api-contract";
import englishManifest from "./locales/en/manifest.json";
import spanishManifest from "./locales/es/manifest.json";

export const LOCALE_KEY = "fw.locale";
export type LocaleReleaseStatus = "stable" | "beta" | "hidden" | "test";
type LocaleManifest = { locale: string; nativeName: string; status: LocaleReleaseStatus };
export const UI_LOCALE_MANIFESTS: Record<UiLocale, LocaleManifest> = {
  en: englishManifest as LocaleManifest,
  es: spanishManifest as LocaleManifest,
};
export const SELECTABLE_UI_LOCALES = SUPPORTED_UI_LOCALES.filter((locale) => {
  const status = UI_LOCALE_MANIFESTS[locale].status;
  return status === "stable" || status === "beta";
});
export function isReleasedUiLocale(locale: UiLocale | null | undefined): locale is UiLocale {
  return locale !== null && locale !== undefined && SELECTABLE_UI_LOCALES.includes(locale);
}
export function canonicalUiLocale(value: string | null | undefined): UiLocale | null { if (!value) return null; const normalized = value.replace("_", "-").toLowerCase(); return SUPPORTED_UI_LOCALES.find((item) => normalized === item || normalized.startsWith(`${item}-`)) ?? null; }
export function readDeviceLocale(): UiLocale | null { try { return canonicalUiLocale(localStorage.getItem(LOCALE_KEY)); } catch { return null; } }
export function writeDeviceLocale(locale: UiLocale | null): void { try { if (locale === null) localStorage.removeItem(LOCALE_KEY); else localStorage.setItem(LOCALE_KEY, locale); } catch { /* storage unavailable */ } }
export function browserLocale(): UiLocale | null { try { for (const language of navigator.languages ?? [navigator.language]) { const match = canonicalUiLocale(language); if (match) return match; } } catch { /* navigator unavailable */ } return null; }
export function resolveLocale(input: { profile?: UiLocale | null | undefined; device?: UiLocale | null | undefined; browser?: UiLocale | null | undefined; server?: UiLocale | null | undefined }): UiLocale {
  return [input.profile, input.device, input.browser, input.server].find(isReleasedUiLocale) ?? "en";
}
