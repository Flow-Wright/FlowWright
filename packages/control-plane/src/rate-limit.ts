/**
 * Per-client token-bucket rate limiter (hardening). Opt-in: only active when
 * a limit is configured. A bucket holds up to `limit` tokens and refills at
 * `limit / windowMs` per ms, so it absorbs bursts up to the limit and then
 * paces requests — abusive clients get 429s while normal dashboard polling fits
 * comfortably under a generous limit.
 *
 * In-memory and per-process: good enough to shield a single server; a shared
 * (store-backed) limiter would be the next step for a multi-node deployment.
 */
export interface RateLimitOptions {
  /** Max requests per window (bucket capacity). */
  limit: number;
  /** Window in ms over which `limit` tokens refill. */
  windowMs: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Whole tokens left after this request. */
  remaining: number;
  /** ms until the next token (0 when allowed). */
  retryAfterMs: number;
}

export interface RateLimiter {
  check(key: string): RateLimitResult;
  /** Current capacity; 0 when disabled. */
  readonly limit: number;
  /** Whether limiting is active (a limit is configured). */
  readonly enabled: boolean;
  /** Current window settings, or undefined when disabled. */
  readonly options: { limit: number; windowMs: number } | undefined;
  /** Reconfigure at runtime (or disable with undefined); resets all buckets. */
  reconfigure(opts: RateLimitOptions | undefined): void;
}

/** Drop idle (full) buckets once the map grows past this, so memory stays bounded. */
const SWEEP_THRESHOLD = 10_000;

/**
 * Create a rate limiter. `initial` may be undefined (disabled — `check` always
 * allows) so the limiter can be enabled later via {@link RateLimiter.reconfigure}
 * without a restart when the editable rate-limit setting changes.
 */
export function createRateLimiter(initial?: RateLimitOptions): RateLimiter {
  const buckets = new Map<string, { tokens: number; updated: number }>();
  let active = false;
  let limit = 0;
  let windowMs = 0;
  let refillPerMs = 0;
  let now: () => number = () => Date.now();

  function reconfigure(opts: RateLimitOptions | undefined): void {
    buckets.clear(); // limit/window changed → start fresh, no stale carry-over
    if (opts === undefined) {
      active = false;
      limit = 0;
      return;
    }
    active = true;
    limit = opts.limit;
    windowMs = opts.windowMs;
    refillPerMs = opts.limit / opts.windowMs;
    now = opts.now ?? (() => Date.now());
  }
  reconfigure(initial);

  return {
    get enabled() {
      return active;
    },
    get limit() {
      return limit;
    },
    get options() {
      return active ? { limit, windowMs } : undefined;
    },
    reconfigure,
    check(key) {
      if (!active) return { allowed: true, remaining: 0, retryAfterMs: 0 };
      const t = now();
      let b = buckets.get(key);
      if (b === undefined) {
        b = { tokens: limit, updated: t };
        buckets.set(key, b);
      } else {
        b.tokens = Math.min(limit, b.tokens + (t - b.updated) * refillPerMs);
        b.updated = t;
      }

      if (buckets.size > SWEEP_THRESHOLD) {
        for (const [k, v] of buckets) {
          if (v.tokens >= limit) buckets.delete(k); // idle/full → safe to forget
        }
      }

      if (b.tokens >= 1) {
        b.tokens -= 1;
        return { allowed: true, remaining: Math.floor(b.tokens), retryAfterMs: 0 };
      }
      return { allowed: false, remaining: 0, retryAfterMs: Math.ceil((1 - b.tokens) / refillPerMs) };
    },
  };
}

function toInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Build rate-limit options from env: FW_RATE_LIMIT (requests) +
 * FW_RATE_WINDOW_MS (window, default 60000). Returns undefined when unset. */
export function parseRateLimit(env: NodeJS.ProcessEnv): RateLimitOptions | undefined {
  const limit = toInt(env.FW_RATE_LIMIT);
  if (limit === undefined) return undefined;
  return { limit, windowMs: toInt(env.FW_RATE_WINDOW_MS) ?? 60_000 };
}
