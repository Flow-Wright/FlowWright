/**
 * Minimal 5-field cron matcher (no external deps). Fields, in order:
 *
 *   minute hour day-of-month month day-of-week
 *
 * Each field supports `*`, a number, a range `a-b`, a list `a,b,c`, and steps
 * `* /n` or `a-b/n`. Day-of-week is 0–6 with Sunday = 0. Matching is done against
 * a concrete `Date` in local time, so a scheduler ticking once a minute can ask
 * "is this expression due now?".
 */

/** Validate a 5-field cron expression; returns an error message or null. */
export function validateCron(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return "cron must have exactly 5 fields (min hour dom month dow)";
  const bounds: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ];
  for (let i = 0; i < 5; i++) {
    const [lo, hi] = bounds[i]!;
    if (!fieldValid(fields[i]!, lo, hi)) return `invalid cron field "${fields[i]}"`;
  }
  return null;
}

/** Does `date` satisfy the cron `expr`? Throws if the expression is malformed. */
export function matchCron(expr: string, date: Date): boolean {
  const err = validateCron(expr);
  if (err !== null) throw new Error(err);
  const fields = expr.trim().split(/\s+/);
  return (
    matchField(fields[0]!, date.getMinutes(), 0, 59) &&
    matchField(fields[1]!, date.getHours(), 0, 23) &&
    matchField(fields[2]!, date.getDate(), 1, 31) &&
    matchField(fields[3]!, date.getMonth() + 1, 1, 12) &&
    matchField(fields[4]!, date.getDay(), 0, 6)
  );
}

function fieldValid(field: string, min: number, max: number): boolean {
  return field.split(",").every((part) => partRange(part, min, max) !== null);
}

function matchField(field: string, value: number, min: number, max: number): boolean {
  return field.split(",").some((part) => {
    const r = partRange(part, min, max);
    if (r === null) return false;
    const [lo, hi, step] = r;
    if (value < lo || value > hi) return false;
    return (value - lo) % step === 0;
  });
}

/** Parse one comma-part into `[lo, hi, step]`, or null if malformed. */
function partRange(part: string, min: number, max: number): [number, number, number] | null {
  let step = 1;
  let range = part;
  const slash = part.indexOf("/");
  if (slash !== -1) {
    step = Number(part.slice(slash + 1));
    range = part.slice(0, slash);
    if (!Number.isInteger(step) || step < 1) return null;
  }

  let lo: number;
  let hi: number;
  if (range === "*") {
    lo = min;
    hi = max;
  } else if (range.includes("-")) {
    const [a, b] = range.split("-");
    lo = Number(a);
    hi = Number(b);
  } else {
    lo = hi = Number(range);
  }
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi || lo < min || hi > max) return null;
  return [lo, hi, step];
}
