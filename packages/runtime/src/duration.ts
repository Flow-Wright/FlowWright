/** Parse a duration string (`"500ms"`, `"30s"`, `"10m"`, `"2h"`) to milliseconds. */
export function parseDuration(input: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(input.trim());
  if (m === null) throw new Error(`invalid duration: ${JSON.stringify(input)}`);
  const value = Number(m[1]);
  const unit = m[2] ?? "ms";
  const mult = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  return value * mult;
}
