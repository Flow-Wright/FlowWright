/**
 * Server notifications arrive as i18n template keys (`notifications.run.failed.title`)
 * plus `renderData` interpolation values; the "notifications" namespace holds the
 * templates, so we strip the namespace prefix and translate client-side.
 */
import type { NotificationDto } from "@flowwright/api-contract";
import { i18n } from "../../i18n";

const strip = (key: string): string => key.replace(/^notifications\./, "");

export function notifTitle(n: NotificationDto): string {
  return i18n.t(strip(n.titleKey) as never, { ns: "notifications", ...n.renderData, defaultValue: n.eventType });
}

export function notifBody(n: NotificationDto): string {
  return i18n.t(strip(n.bodyKey) as never, { ns: "notifications", ...n.renderData, defaultValue: "" });
}
