/**
 * Uniform error envelope and a small Result type for request parsing. Keeping
 * these framework-independent means the same parsers run in the server today and
 * could run in a Fastify schema hook or a worker tomorrow without change.
 */

/** The shape every error response uses: a stable `error` string plus optional detail. */
export interface ApiError {
  error: string;
  /** Stable localization key. Older servers/clients may omit or ignore it. */
  code?: string;
  /** Inert values interpolated by a client that recognizes `code`. */
  params?: Record<string, string | number | boolean | null>;
  details?: unknown;
}

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ApiError };

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function fail<T = never>(error: string, details?: unknown): Result<T> {
  return { ok: false, error: details === undefined ? { error } : { error, details } };
}
