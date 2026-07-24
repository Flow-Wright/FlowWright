import { i18n } from "./index";
const locale = (): string => i18n.resolvedLanguage ?? i18n.language ?? "en";

// The user's chosen display timezone (IANA). undefined → browser-local zone.
// Set on profile load / change; every DateTimeFormat below honors it.
let currentTimeZone: string | undefined;
function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
export function setDisplayTimeZone(tz: string | null | undefined): void {
  // Guard the localStorage / server-config trust boundary: a bad value must not
  // throw inside every formatDateTime call — fall back to the browser zone.
  currentTimeZone = tz && isValidTimeZone(tz) ? tz : undefined;
}

export const TZ_KEY = "fw.timezone";
export function readDeviceTimeZone(): string | null {
  try {
    return localStorage.getItem(TZ_KEY);
  } catch {
    return null;
  }
}
export function writeDeviceTimeZone(tz: string | null): void {
  try {
    if (tz === null) localStorage.removeItem(TZ_KEY);
    else localStorage.setItem(TZ_KEY, tz);
  } catch {
    /* storage unavailable */
  }
}
export function resolveTimeZone(input: {
  account?: string | null | undefined;
  device?: string | null | undefined;
  server?: string | null | undefined;
}): string | undefined {
  return [input.account, input.device, input.server].find((v) => typeof v === "string" && v !== "") ?? undefined;
}
const zoned = (options: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions =>
  currentTimeZone ? { ...options, timeZone: currentTimeZone } : options;

export const formatDateTime = (ms: number): string =>
  new Intl.DateTimeFormat(locale(), zoned({
    dateStyle: "medium",
    timeStyle: "medium",
  })).format(ms);
/** Full date-time plus the display zone's abbreviation ("Jul 19, 2026, 17:02:11 GMT-3"). */
export const formatDateTimeWithZone = (ms: number): string =>
  new Intl.DateTimeFormat(locale(), zoned({
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  })).format(ms);
export const formatDate = (
  ms: number,
  options: Intl.DateTimeFormatOptions = { dateStyle: "medium" }
): string => new Intl.DateTimeFormat(locale(), zoned(options)).format(ms);
export const formatTime = (
  ms: number,
  options: Intl.DateTimeFormatOptions = { timeStyle: "short" }
): string => new Intl.DateTimeFormat(locale(), zoned(options)).format(ms);
const relativePair = (ms: number, now: number): [number, Intl.RelativeTimeFormatUnit] => {
  const seconds = Math.round((ms - now) / 1000);
  const abs = Math.abs(seconds);
  return abs < 60
    ? [seconds, "second"]
    : abs < 3600
    ? [Math.round(seconds / 60), "minute"]
    : abs < 86400
    ? [Math.round(seconds / 3600), "hour"]
    : [Math.round(seconds / 86400), "day"];
};
export const formatRelativeTime = (ms: number, now = Date.now()): string =>
  new Intl.RelativeTimeFormat(locale(), { numeric: "auto" }).format(...relativePair(ms, now));
export const formatCompactRelativeTime = (ms: number, now = Date.now()): string =>
  new Intl.RelativeTimeFormat(locale(), { numeric: "always", style: "narrow" }).format(...relativePair(ms, now));
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"] as const;
  let value = bytes;
  let index = 0;
  while (Math.abs(value) >= 1024 && index < 3) {
    value /= 1024;
    index++;
  }
  const number = new Intl.NumberFormat(locale(), {
    minimumFractionDigits: index ? 1 : 0,
    maximumFractionDigits: index ? 1 : 0,
  }).format(value);
  return `${number} ${units[index]}`;
}
export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  return seconds < 60
    ? `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(
        seconds
      )}s`
    : `${Math.floor(seconds / 60)}m${Math.round(seconds % 60)}s`;
}
