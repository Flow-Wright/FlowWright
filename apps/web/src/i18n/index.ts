import i18n from "i18next";
import resourcesToBackend from "i18next-resources-to-backend";
import { initReactI18next } from "react-i18next";
import { browserLocale, readDeviceLocale, resolveLocale } from "./locale";
import common from "./locales/en/common.json";
import auth from "./locales/en/auth.json";
import errors from "./locales/en/errors.json";
import shell from "./locales/en/shell.json";
type Catalog = Record<string, unknown>;
type CatalogModule = { default: Catalog } | Catalog;
const STARTUP_NAMESPACES = ["common", "auth", "errors", "shell"] as const;
const STARTUP_NAMESPACE_SET = new Set<string>(STARTUP_NAMESPACES);
export const UI_NAMESPACES = [
  ...STARTUP_NAMESPACES,
  "settings",
  "dashboard",
  "workspaces",
  "projects",
  "runs",
  "workers",
  "credentials",
  "audit",
  "integrations",
  "onboarding",
  "notifications",
] as const;
const startupEnglish: Record<string, Record<string, unknown>> = {
  common,
  auth,
  errors,
  shell,
};
const catalogs = import.meta.glob<CatalogModule>([
  "./locales/{en,es}/*.json",
  "!./locales/{en,es}/manifest.json",
  "!./locales/en/{common,auth,errors,shell}.json",
  "!./locales/es/{common,auth,errors,shell}.json",
]);
const loadSpanishStartup = () => import("./locales/es/startup");
const unwrapCatalog = (module: CatalogModule): Catalog => {
  const candidate = (module as { default?: unknown }).default;
  return candidate !== null && typeof candidate === "object"
    ? (candidate as Catalog)
    : (module as Catalog);
};
const accent = (text: string): string =>
  text.replace(
    /[A-Za-z]/g,
    (letter) =>
      ({
        a: "à",
        e: "ë",
        i: "ï",
        n: "ñ",
        o: "ô",
        u: "ü",
        A: "À",
        E: "Ë",
        I: "Ï",
        N: "Ñ",
        O: "Ô",
        U: "Ü",
      }[letter] ?? letter)
  );
const pseudo = (value: unknown, language: string): unknown =>
  typeof value === "string"
    ? value
        // Keep {{placeholders}} and uppercase acronyms (API, URL, SSH…) intact —
        // they're technical identifiers, not prose to accent or mirror.
        .split(/({{.*?}}|[A-Z]{2,})/g)
        .map((part) =>
          part.startsWith("{{") || /^[A-Z]{2,}$/.test(part)
            ? part
            : language.toLowerCase() === "ar-xb"
            ? `\u202e${[...part].reverse().join("")}\u202c`
            : `[${accent(part)}~~]`
        )
        .join("")
    : value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
          key,
          pseudo(child, language),
        ])
      )
    : value;
export const loadCatalog = async (
  language: string,
  namespace: string
): Promise<Catalog> => {
  const lower = language.toLowerCase();
  const locale = lower.startsWith("es") ? "es" : "en";
  const bundled = locale === "en" ? startupEnglish[namespace] : undefined;
  if (bundled !== undefined) {
    return lower === "en-xa" || lower === "ar-xb"
      ? (pseudo(bundled, lower) as Catalog)
      : bundled;
  }
  if (locale === "es" && STARTUP_NAMESPACE_SET.has(namespace)) {
    const module = await loadSpanishStartup();
    const catalog = module.startup[namespace];
    if (catalog === undefined) throw new Error(`Missing catalog es/${namespace}`);
    return catalog;
  }
  const load = catalogs[`./locales/${locale}/${namespace}.json`];
  if (!load) throw new Error(`Missing catalog ${locale}/${namespace}`);
  const catalog = unwrapCatalog(await load());
  return lower === "en-xa" || lower === "ar-xb"
    ? (pseudo(catalog, lower) as Catalog)
    : catalog;
};
const backend = resourcesToBackend(loadCatalog);

export async function changeLanguageResources(target: string): Promise<void> {
  const current = i18n.resolvedLanguage ?? i18n.language;
  const loadedNamespaces = Object.keys(i18n.getDataByLanguage(current) ?? {});
  await Promise.all(
    loadedNamespaces.map(async (namespace) => {
      const catalog = await loadCatalog(target, namespace);
      i18n.addResourceBundle(target, namespace, catalog, true, true);
    })
  );
  await i18n.changeLanguage(target);
}
function applyDocumentLocale(language: string): void {
  document.documentElement.lang = language;
  document.documentElement.dir = i18n.dir(language);
}
export async function initI18n(): Promise<void> {
  const requestedPseudo =
    typeof location === "undefined"
      ? null
      : new URLSearchParams(location.search).get("pseudo");
  const initial =
    requestedPseudo === "en-XA" || requestedPseudo === "ar-XB"
      ? requestedPseudo
      : resolveLocale({ device: readDeviceLocale(), browser: browserLocale() });
  if (!i18n.isInitialized)
    await i18n
      .use(backend)
      .use(initReactI18next)
      .init({
        lng: initial,
        fallbackLng: "en",
        resources: { en: { common, auth, errors, shell } },
        partialBundledLanguages: true,
        supportedLngs: ["en", "es", "en-XA", "ar-XB"],
        ns: [...STARTUP_NAMESPACES],
        defaultNS: "common",
        fallbackNS: "common",
        interpolation: { escapeValue: false },
        react: { useSuspense: true },
        returnNull: false,
      });
  applyDocumentLocale(i18n.resolvedLanguage ?? i18n.language);
  i18n.on("languageChanged", applyDocumentLocale);
}

interface ViewTransition { ready: Promise<void>; }
type StartViewTransition = (callback: () => void | Promise<unknown>) => ViewTransition;

/**
 * Change the UI language with a true cross-fade (View Transitions API): the old and new
 * text snapshots dissolve into each other, so nothing dims — deliberately smoother and
 * subtler than the theme change's circular reveal (see shared/lib/theme.ts), and unlike a
 * whole-screen opacity dip (which reads as a flicker). The callback returns the
 * `changeLanguage` promise so the API captures the *new* language before cross-fading.
 * Falls back to an instant swap under reduced-motion or without the API.
 */
export function switchLanguage(target: string): void {
  const apply = async (): Promise<unknown> => {
    return changeLanguageResources(target);
  };
  const start = (document as unknown as { startViewTransition?: StartViewTransition }).startViewTransition;
  let reduce = false;
  try { reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { /* no matchMedia */ }
  if (reduce || typeof start !== "function") { void apply(); return; }
  const transition = start.call(document, apply);
  void transition.ready
    .then(() => {
      const opts = { duration: 320, easing: "ease-in-out" };
      document.documentElement.animate({ opacity: [0, 1] }, { ...opts, pseudoElement: "::view-transition-new(root)" });
      document.documentElement.animate({ opacity: [1, 0] }, { ...opts, pseudoElement: "::view-transition-old(root)" });
    })
    .catch(() => { /* transition skipped or interrupted — the language still applied */ });
}

export { i18n };
