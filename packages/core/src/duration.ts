/** Parse a duration string (`"500ms"`, `"30s"`, `"10m"`, `"2h"`) to milliseconds. */
export function parseDuration(input: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(input.trim());
  if (m === null) throw new Error(`invalid duration: ${JSON.stringify(input)}`);
  const value = Number(m[1]);
  const unit = m[2] ?? "ms";
  const mult = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  return value * mult;
}

/** True when a duration string omits its unit — `"10"` parses as 10ms, which is
 *  never what anyone means. Rejected at validate time, still parsed at run time
 *  so already-stored plans keep working. */
export function isUnitlessDuration(input: string): boolean {
  return /^\d+(?:\.\d+)?$/.test(input.trim());
}
