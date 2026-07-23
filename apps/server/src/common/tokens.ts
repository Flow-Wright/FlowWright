/**
 * Dependency-injection tokens for the framework-independent pieces the Nest
 * control-plane host depends on. The host injects these by token (never by
 * concrete type), so controllers stay decoupled from how the store/auth/info
 * are constructed and no `@flowwright/*` domain package ever imports Nest.
 */
export const STORE = Symbol("fw.store");
export const AUTH_PROVIDER = Symbol("fw.authProvider");
export const SERVER_INFO = Symbol("fw.serverInfo");
/** A pre-built read `ServiceContext` (store + logsRoot + env + genId) the read
 * controllers pass straight to the `svc.*` application services. */
export const SERVICE_CTX = Symbol("fw.serviceCtx");
/** Directory of the built web app (apps/web/dist), or undefined to fall back to
 * the embedded prototype UI. Consumed by the dashboard/static fallback. */
export const WEB_ROOT = Symbol("fw.webRoot");
/** Shared secret for inbound provider webhooks; undefined disables them. */
export const WEBHOOK_SECRET = Symbol("fw.webhookSecret");
/** Per-client rate limiter, or undefined to disable rate limiting. */
export const RATE_LIMITER = Symbol("fw.rateLimiter");
/** Active retention policy: the storage quota + the manual-GC policy. */
export const RETENTION = Symbol("fw.retention");
/** Static, non-secret server-config facts for `GET /api/config`. */
export const CONFIG_FACTS = Symbol("fw.configFacts");
/** Dedicated bearer token that authorizes `GET /api/metrics` (Prometheus scrape)
 * without a user account; undefined → metrics needs a normal authenticated reader. */
export const METRICS_TOKEN = Symbol("fw.metricsToken");
/** The server logger — injected so the config controller can change its level live. */
export const LOGGER = Symbol("fw.logger");
/** Re-read + apply the config file (config-as-code); undefined when no file is configured. */
export const CONFIG_RELOAD = Symbol("fw.configReload");
