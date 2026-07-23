import { z } from "zod";

/** Locales whose catalogs are bundled with the FlowWright web application. */
export const SUPPORTED_UI_LOCALES = ["en", "es"] as const;
export const UiLocaleSchema = z.enum(SUPPORTED_UI_LOCALES);
export type UiLocale = z.infer<typeof UiLocaleSchema>;

