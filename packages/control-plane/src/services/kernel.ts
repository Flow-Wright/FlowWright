/**
 * Application services — the control-plane use cases, free of any HTTP/transport
 * knowledge. Nest controllers parse the request, authenticate/authorize, then
 * call these; a service returns a typed value or a {@link ServiceError} that the
 * controller maps to a status code.
 *
 * This is the service seam consumed by transport hosts and covered by package
 * tests.
 *
 * This module holds the shared service core: the execution context, result
 * types, and small cross-cutting helpers (audit, unique-violation detection)
 * that every other services/* module depends on.
 */
import type { Policy, PolicyViolation } from "@flowwright/core";
import {
  FileArtifactStore,
  FileLogStore,
  type ArtifactStore,
  type LogStore,
  type RunStore,
  type StepExecutor,
} from "@flowwright/runtime";
import type { AuthMode } from "../auth.js";
import type {
  AuditEventDto,
  MfaPolicy,
  RegistrationMode,
} from "@flowwright/api-contract";
import type { RunQueue } from "../queue.js";
import type { MetricsRegistry } from "../metrics-registry.js";
import type { EventNotifier } from "../event-notifier.js";
import type {
  ProviderAdapterFactories,
  SourceControlProviderRegistry,
} from "../source-control/provider-adapter.js";

/** Execution context a service needs — no request, response, token, or webhook secret. */
export interface ServiceContext {
  store: RunStore;
  logsRoot: string;
  env: Record<string, string>;
  genId: () => string;
  cwd?: string;
  policy?: Policy;
  executor?: StepExecutor;
  queue?: RunQueue;
  now?: () => number;
  /** Key to encrypt/decrypt this project's secrets. Undefined → secrets disabled. */
  secretKey?: Buffer;
  /** The principal performing the action, recorded in the audit log. */
  actor?: string;
  /** In-process runtime metrics registry, when the host wires one. */
  metrics?: MetricsRegistry;
  /** Run-event fanout notifier: wakes SSE streamers on append. */
  notifier?: EventNotifier;
  /** Where artifact bytes live. Default: filesystem under `logsRoot`. */
  artifactStore?: ArtifactStore;
  /** Where per-stage log bytes live. Default: filesystem under `logsRoot`. */
  logStore?: LogStore;
  /** Registered source-control provider adapters. Absent → no
   * provider integrations available. */
  providerRegistry?: SourceControlProviderRegistry;
  /** App-layer adapter constructors, keyed by provider name. The host
   * injects these so the provider registry can be rebuilt from DB config without
   * control-plane importing a provider SDK. Absent → no real providers can be built. */
  providerFactories?: ProviderAdapterFactories;
  /** Public base URL of this control plane, for provider callback/webhook
   * URLs. Absent → provider status links are omitted (execution unaffected). */
  externalBaseUrl?: string;
  /** Email delivery adapter. Absent → email channel disabled;
   * verification and test emails fail with a clear error. */
  emailAdapter?: import("../notifications-email.js").EmailDeliveryAdapter;
  /** Live email circuit-breaker state (metrics), when the delivery worker runs in-process. */
  emailCircuitOpen?: () => boolean;
  /** Webhook channel sender: proxy-aware fetch for test sends. */
  webhookSender?: { fetch: typeof globalThis.fetch };
  /** Boot-default MFA policy. A persisted meta override wins; the login
   * and step-up services read the effective value from `store` + this default. */
  mfaPolicy?: MfaPolicy;
  /** Boot-default self-service registration mode. A persisted meta
   * override wins; the register service reads the effective value from `store`. */
  registrationMode?: RegistrationMode;
  /** Boot-default auth mode. The register service reads the effective value to
   * reject registration on an auth-disabled instance. */
  authMode?: AuthMode;
  /** The outbound-proxy revision this process actually booted with.
   * The admin read compares it to the configured revision to flag a pending
   * restart. Absent → treated as up to date (no restart pending). */
  outboundProxyActiveRevision?: number;
  /** Hot-apply an SMTP config change to the running email delivery worker.
   * Injected by the host so control-plane stays SMTP-free; absent
   * in contexts with no worker (CLI, boot before the worker starts). */
  smtpApply?: (row: import("@flowwright/runtime").SmtpConfigRow | null) => void;
  /** Ephemeral Git proxy env builder for clone/fetch. Threaded into
   * `runProject`; absent → direct git. */
  gitProxyEnv?: (repoUrl: string) => Record<string, string>;
}

/** The configured {@link ArtifactStore}, defaulting to the filesystem layout. */
export function artifactStoreOf(ctx: ServiceContext): ArtifactStore {
  return ctx.artifactStore ?? new FileArtifactStore(ctx.logsRoot);
}

/** The configured {@link LogStore}, defaulting to the filesystem layout. */
export function logStoreOf(ctx: ServiceContext): LogStore {
  return ctx.logStore ?? new FileLogStore(ctx.logsRoot);
}

export type ServiceError = (
  | { kind: "not_found"; message: string }
  | { kind: "unauthorized"; message: string }
  | { kind: "conflict"; message: string }
  | { kind: "forbidden"; message: string; violations?: PolicyViolation[] }
  | { kind: "invalid"; message: string; details?: unknown }
) & {
  code?: string;
  params?: Record<string, string | number | boolean | null>;
};

export type ServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export const ok = <T>(value: T): ServiceResult<T> => ({ ok: true, value });
export const fail = (error: ServiceError): ServiceResult<never> => ({
  ok: false,
  error,
});
export const invalid = (message: string, details?: unknown): ServiceResult<never> =>
  fail(details === undefined ? { kind: "invalid", message } : { kind: "invalid", message, details });
export const forbidden = (message: string): ServiceResult<never> =>
  fail({ kind: "forbidden", message });
export const notFound = (message: string): ServiceResult<never> =>
  fail({ kind: "not_found", message });
export const conflict = (message: string): ServiceResult<never> =>
  fail({ kind: "conflict", message });

/** Current time per the context's clock override (tests inject a fixed
 * clock); shared across every section since each reads/writes timestamps. */
export function now(ctx: ServiceContext): number {
  return (ctx.now ?? Date.now)();
}

/** True when a store write failed a UNIQUE constraint — covers both node:sqlite
 * (`errcode` 2067 / "UNIQUE constraint failed") and PostgreSQL (`code` 23505).
 * Lets identity services translate a duplicate-name/email race into a clean
 * conflict instead of a 500. */
export function isUniqueViolation(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const err = e as { code?: unknown; errcode?: unknown; message?: unknown };
  return (
    err.code === "23505" ||
    err.errcode === 2067 ||
    (typeof err.message === "string" && err.message.includes("UNIQUE constraint failed"))
  );
}

/** Append an immutable audit record. Best-effort: never fails the mutation. */
export async function recordAudit(
  ctx: ServiceContext,
  action: string,
  target: string,
  details?: Record<string, unknown>,
  workspaceId?: string | null
): Promise<void> {
  try {
    await ctx.store.appendAudit({
      at: now(ctx),
      actor: ctx.actor ?? "anonymous",
      action,
      target,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(details ? { details: JSON.stringify(details) } : {}),
    });
  } catch {
    /* audit is append-only and best-effort; a write error never blocks the command */
  }
}

/** Default and hard-cap page sizes for the audit log. The audit table
 * grows with every mutating operation, so reads are always bounded — a caller
 * can page backwards with the `before` seq cursor but never pull the whole log. */
export const AUDIT_DEFAULT_LIMIT = 200;
export const AUDIT_MAX_LIMIT = 500;

export async function listAudit(
  ctx: ServiceContext,
  opts?: {
    target?: string;
    actor?: string;
    workspaceId?: string;
    limit?: number;
    before?: number;
  }
): Promise<AuditEventDto[]> {
  const limit =
    opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(Math.floor(opts.limit), AUDIT_MAX_LIMIT)
      : AUDIT_DEFAULT_LIMIT;
  const before =
    opts?.before !== undefined && Number.isFinite(opts.before)
      ? opts.before
      : undefined;
  return ctx.store.listAudit({
    ...(opts?.target !== undefined ? { target: opts.target } : {}),
    ...(opts?.actor !== undefined ? { actor: opts.actor } : {}),
    ...(opts?.workspaceId !== undefined
      ? { workspaceId: opts.workspaceId }
      : {}),
    limit,
    ...(before !== undefined ? { before } : {}),
  });
}
