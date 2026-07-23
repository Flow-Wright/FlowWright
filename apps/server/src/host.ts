/**
 * Compose the NestJS control-plane host from the shared control-plane config
 * shape. This is the single place the production daemon (`main.ts`) and the
 * HTTP integration tests build the host,
 * so there is exactly one wiring: execution plane (queue/scheduler/GC) +
 * token auth + read `ServiceContext` + per-client rate limiting + the Nest app
 * (Fastify adapter, `rawBody` for upload/webhook, `bodyLimit` for 413).
 */
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyInstance } from "fastify";
import fastifyCompress from "@fastify/compress";
import fastifyStatic from "@fastify/static";
import type { RunStore, StepExecutor, SmtpConfigRow } from "@flowwright/runtime";
import {
  composeExecution,
  type EmailApplyConfig,
  createRateLimiter,
  createInProcessEventNotifier,
  createTokenAuthProvider,
  effectiveAuthMode,
  effectiveMfaPolicy,
  effectiveExternalBaseUrl,
  createDeliveryReconciler,
  createStatusReporter,
  createInstallationReconciler,
  createMemberSyncReconciler,
  createCommitBackfillReconciler,
  rebuildProviderRegistry,
  effectiveRateLimit,
  instrumentStoreWrites,
  MetricsRegistry,
  notifyOnAppend,
  silentLogger,
  type ConfigApplies,
  type ControlPlaneConfig,
  type ControlPlaneInfo,
  type EventNotifier,
  type Logger,
  type OperationalDefaults,
  type RateLimiter,
  type RunQueue,
  type ProviderAdapterFactories,
  type ServiceContext,
  type SourceControlProviderRegistry,
  newId,
} from "@flowwright/control-plane";
import { createPostgresEventNotifier } from "@flowwright/store-postgres";
import { WORKER_PROTOCOL_VERSION, type MfaPolicy, type RegistrationMode, type ThemeMode, type UiLocale } from "@flowwright/api-contract";
import { AppModule } from "./app.module.js";
import { attachRequestObservability } from "./common/request-log.js";
import { applyServerConfigFile, type ReloadResult } from "./config-runtime.js";
import type { ServerConfigFacts } from "./config/config.controller.js";

const DEFAULT_MAX_BODY = 16 * 1024 * 1024;

export interface NestHostConfig extends ControlPlaneConfig {
  /** Pre-built queue to reuse (the caller owns its lifecycle). Default: compose one. */
  queue?: RunQueue;
  /** Executor for inline runs (upload/replay). Default: local shell. */
  executor?: StepExecutor;
  /** Run-id generator (injectable for tests). */
  genId?: () => string;
  /** Max accepted request body (→ 413). Default 16 MiB. */
  maxBodyBytes?: number;
  /** Process start time, for `uptimeMs`. Default now. */
  startedAt?: number;
  /** Dedicated Prometheus scrape token for `GET /api/metrics`. */
  metricsToken?: string;
  /** Path to the config file, enabling SIGHUP / `POST /api/admin/reload`. */
  configFilePath?: string;
  /** Env/boot defaults a cleared file override reverts to (for reload). */
  operationalDefaults?: OperationalDefaults;
  /** Configured listen port, surfaced (non-secret) in `GET /api/config`. */
  port?: number;
  /** Whether the port came from the config file (vs the environment). */
  portFromFile?: boolean;
  /** Absolute data directory, surfaced to admins in `GET /api/config`. */
  dataDir?: string;
  /** Boot default for the MFA policy; file/UI can override at runtime. */
  mfaPolicy?: MfaPolicy;
  /** Boot default for self-service registration; file/UI override at runtime. */
  registrationMode?: RegistrationMode;
  /** Shared metrics registry (so outbound counters recorded by the
   * outbound context reach `/api/metrics`). Omitted → the host creates its own. */
  metrics?: MetricsRegistry;
  /** Boot default for the web UI theme (file/UI can override at runtime). */
  defaultTheme?: ThemeMode;
  /** Boot default for whether the theme is enforced for all users. */
  enforceTheme?: boolean;
  /** Boot default for web UI language; users may always override it. */
  defaultLocale?: UiLocale;
  /** Boot default for the instance-wide display timezone (IANA); null = browser-auto. */
  defaultTimezone?: string;
  /** PostgreSQL connection string when the store is Postgres-backed. When
   * set, the host fans out SSE wake-ups via `LISTEN/NOTIFY`  instead of
   * the in-process notifier. */
  databaseUrl?: string;
  /** Registered source-control provider adapters. Built from DB
   * config at boot and rebuilt at runtime — pass an empty registry and the factories. */
  providerRegistry?: SourceControlProviderRegistry;
  /** App-layer adapter constructors, so the registry can be built/rebuilt
   * from DB config without control-plane importing a provider SDK. */
  providerFactories?: ProviderAdapterFactories;
  /** App-layer builder that turns a stored SMTP row into a live email transport,
   * so an admin edit hot-applies without a restart and control-plane stays
   * SMTP-free. Returns `undefined` when the row is disabled/absent (email off). */
  buildEmailAdapter?: (row: SmtpConfigRow | null) => EmailApplyConfig | undefined;
  /** Public base URL of this control plane, for provider callback/webhook
   * URLs and status links. */
  externalBaseUrl?: string;
}

export interface NestHost {
  app: NestFastifyApplication;
  /** Close the app, then stop the scheduler/GC and drain the queue. */
  shutdown(): Promise<void>;
  info: ControlPlaneInfo;
  /** Re-read the config file and apply it live (operational + resources). No-op
   * when no config file path was supplied. Used by SIGHUP and the reload endpoint. */
  reload(): Promise<ReloadResult>;
}

export async function createNestHost(cfg: NestHostConfig): Promise<NestHost> {
  // a single in-process metrics registry, fed by the instrumented
  // store's hot write paths (claim/append/heartbeat). The same wrapped store
  // backs both the worker loop and the service context so their claim/event/DB
  // writes are all counted.
  const metrics = cfg.metrics ?? new MetricsRegistry();
  // wake SSE streamers the instant an event is appended, so live viewers
  // stop polling the DB every 200ms. Postgres  fans out cross-process via
  // `LISTEN/NOTIFY` (the store self-notifies on append); SQLite uses an in-process
  // notifier fed by wrapping the store's append. Durable log stays authoritative.
  const instrumented = instrumentStoreWrites(cfg.store, metrics);
  let notifier: EventNotifier;
  let store: RunStore;
  if (cfg.databaseUrl !== undefined) {
    const pg = createPostgresEventNotifier(cfg.databaseUrl);
    await pg.start();
    notifier = pg;
    store = instrumented; // the Postgres store issues pg_notify on append
  } else {
    const inproc = createInProcessEventNotifier();
    notifier = inproc;
    store = notifyOnAppend(instrumented, inproc);
  }

  let emailCircuitOpen: (() => boolean) | undefined;
  // Execution: reuse a caller-supplied queue (the caller owns its lifecycle),
  // else compose the full plane (queue + crash recovery + scheduler + GC).
  let queue = cfg.queue;
  let execShutdown: () => Promise<void> = async () => {};
  let info: ControlPlaneInfo = { concurrency: 0, recovered: 0, scheduled: 0, webhooksEnabled: cfg.webhookSecret !== undefined };
  let applyEmail: ((next: EmailApplyConfig) => void) | undefined;
  if (queue === undefined) {
    const exec = await composeExecution({ ...cfg, store });
    queue = exec.queue;
    execShutdown = exec.shutdown;
    info = exec.info;
    if (exec.emailCircuitOpen !== undefined) emailCircuitOpen = exec.emailCircuitOpen;
    applyEmail = exec.applyEmail;
  }

  // Dynamic mode: auth enforcement is runtime-editable, so resolve the effective
  // mode (persisted override over the boot mode) on every `configured` check.
  const bootAuthMode = cfg.authMode ?? "required";
  const bootMfaPolicy = cfg.mfaPolicy ?? "optional";
  const auth = createTokenAuthProvider({
    store: cfg.store,
    mode: () => effectiveAuthMode(cfg.store, bootAuthMode),
    mfaPolicy: () => effectiveMfaPolicy(cfg.store, bootMfaPolicy),
  });
  const ctx: ServiceContext = {
    store,
    logsRoot: cfg.logsRoot,
    env: cfg.env ?? {},
    genId: cfg.genId ?? (() => newId("srv", 5)),
    queue,
    metrics,
    notifier,
    ...(cfg.artifactStore !== undefined ? { artifactStore: cfg.artifactStore } : {}),
    ...(cfg.logStore !== undefined ? { logStore: cfg.logStore } : {}),
    ...(cfg.cwd !== undefined ? { cwd: cfg.cwd } : {}),
    ...(cfg.policy ? { policy: cfg.policy } : {}),
    ...(cfg.executor ? { executor: cfg.executor } : {}),
    ...(cfg.secretKey !== undefined ? { secretKey: cfg.secretKey } : {}),
    ...(cfg.providerRegistry !== undefined ? { providerRegistry: cfg.providerRegistry } : {}),
    ...(cfg.providerFactories !== undefined ? { providerFactories: cfg.providerFactories } : {}),
    ...(cfg.externalBaseUrl !== undefined ? { externalBaseUrl: cfg.externalBaseUrl } : {}),
    ...(cfg.gitProxyEnv !== undefined ? { gitProxyEnv: cfg.gitProxyEnv } : {}),
    ...(cfg.email !== undefined ? { emailAdapter: cfg.email.adapter } : {}),
    ...(emailCircuitOpen !== undefined ? { emailCircuitOpen } : {}),
    ...(cfg.webhooks !== undefined ? { webhookSender: { fetch: cfg.webhooks.fetch } } : {}),
    mfaPolicy: cfg.mfaPolicy ?? "optional",
    registrationMode: cfg.registrationMode ?? "closed",
    authMode: cfg.authMode ?? "required",
  };
  // The outbound proxy is boot-time infrastructure: capture the revision
  // this process started with so a later admin edit (which bumps the configured
  // revision) surfaces as restart-required.
  ctx.outboundProxyActiveRevision = (await cfg.store.getOutboundProxy())?.revision ?? 0;
  // Hot-apply admin SMTP edits to the running delivery worker (no restart). The
  // host owns the SMTP transport (nodemailer), so the app-layer `buildEmailAdapter`
  // turns a stored row into a live transport; control-plane just calls `smtpApply`.
  if (applyEmail !== undefined && cfg.buildEmailAdapter !== undefined) {
    const build = cfg.buildEmailAdapter;
    const apply = applyEmail;
    ctx.smtpApply = (row: SmtpConfigRow | null): void => {
      const next = build(row);
      apply(next ?? {});
      if (next?.adapter !== undefined) ctx.emailAdapter = next.adapter;
      else delete (ctx as { emailAdapter?: unknown }).emailAdapter;
    };
  }
  // externalBaseUrl is a runtime-editable knob — resolve the effective value
  // (a persisted file/UI override wins over the boot value) onto the shared context.
  const bootExternalBaseUrl = await effectiveExternalBaseUrl(cfg.store, cfg.externalBaseUrl);
  if (bootExternalBaseUrl !== undefined) ctx.externalBaseUrl = bootExternalBaseUrl;
  /** Mutate the shared context's public base URL live (config PATCH / file reload). */
  const setExternalBaseUrl = (v: string | undefined): void => {
    if (v !== undefined) ctx.externalBaseUrl = v;
    else delete (ctx as { externalBaseUrl?: string }).externalBaseUrl;
  };
  // build the source-control provider registry from admin-managed DB config
  // (mutates the shared registry in place). Rebuilt on every admin write; here it
  // seeds the registry at boot so configured providers are live immediately.
  await rebuildProviderRegistry(ctx);
  // re-drive orphaned/failed provider deliveries from their stored event.
  const deliveryReconciler = createDeliveryReconciler({ ctx });
  deliveryReconciler.start();
  // converge provider commit statuses for provider-triggered runs.
  const statusReporter = createStatusReporter({ ctx });
  statusReporter.start();
  // reconcile installation health (permission drift, suspension, re-sync).
  const installationReconciler = createInstallationReconciler({ ctx });
  installationReconciler.start();
  // map org members into their workspaces (opt-in per installation).
  const memberSyncReconciler = createMemberSyncReconciler({ ctx });
  memberSyncReconciler.start();
  // pull commit history for tracked branches + backfill run git_shas missing commit metadata.
  const commitBackfillReconciler = createCommitBackfillReconciler({ ctx });
  commitBackfillReconciler.start();
  // Always build a limiter (disabled when no effective rate-limit) so the setting
  // can be turned on/off at runtime; a persisted override wins over the env value.
  const rateLimiter: RateLimiter = createRateLimiter(await effectiveRateLimit(cfg.store, cfg.rateLimit));

  // Config-as-code reload: re-read the file and apply its operational + resources
  // sections to these live objects. No-op when no file path was configured.
  const reloadLogger: Logger = cfg.logger ?? silentLogger;
  const applies: ConfigApplies = { limiter: rateLimiter, logger: reloadLogger, queue, setExternalBaseUrl };
  const reload = async (): Promise<ReloadResult> =>
    cfg.configFilePath === undefined
      ? { ok: true, operationalApplied: false, restartRequired: [] }
      : applyServerConfigFile({
          configFilePath: cfg.configFilePath,
          ctx,
          applies,
          defaults: cfg.operationalDefaults ?? { logLevel: reloadLogger.level, concurrency: info.concurrency },
          env: cfg.env ?? {},
          logger: reloadLogger,
        });
  const configFacts: ServerConfigFacts = {
    authMode: cfg.authMode ?? "required",
    mfaPolicy: cfg.mfaPolicy ?? "optional",
    registrationMode: cfg.registrationMode ?? "closed",
    webhookConfigured: cfg.webhookSecret !== undefined,
    secretKeyConfigured: cfg.secretKey !== undefined,
    rateLimitConfigured: rateLimiter.enabled,
    workersMode: info.concurrency > 0 ? "in-process" : "delegated",
    concurrency: info.concurrency,
    workerProtocol: WORKER_PROTOCOL_VERSION,
    port: cfg.port ?? 4317,
    portFromFile: cfg.portFromFile ?? false,
    defaultTheme: cfg.defaultTheme ?? "dark",
    enforceTheme: cfg.enforceTheme ?? false,
    defaultLocale: cfg.defaultLocale ?? "en",
    defaultTimezone: cfg.defaultTimezone ?? null,
    ...(cfg.retention?.maxArtifactBytes !== undefined ? { artifactQuotaBytes: cfg.retention.maxArtifactBytes } : {}),
    ...(cfg.dataDir !== undefined ? { dataDir: cfg.dataDir } : {}),
  };

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot({
      store,
      auth,
      ctx,
      configFacts,
      info: { startedAt: cfg.startedAt ?? Date.now(), ...(cfg.version !== undefined ? { version: cfg.version } : {}) },
      reload,
      ...(cfg.webRoot !== undefined ? { webRoot: cfg.webRoot } : {}),
      ...(cfg.webhookSecret !== undefined ? { webhookSecret: cfg.webhookSecret } : {}),
      ...(cfg.logger !== undefined ? { logger: cfg.logger } : {}),
      rateLimiter,
      ...(cfg.retention !== undefined ? { retention: cfg.retention } : {}),
      ...(cfg.metricsToken !== undefined ? { metricsToken: cfg.metricsToken } : {}),
    }),
    // forceCloseConnections: on shutdown, drop keep-alive sockets so app.close
    // doesn't hang waiting for them. Hijacked download/SSE responses leave sockets
    // Fastify no longer tracks as "idle", so close them outright.
    new FastifyAdapter({ bodyLimit: cfg.maxBodyBytes ?? DEFAULT_MAX_BODY, forceCloseConnections: true }),
    // rawBody: capture the unparsed body for the upload (IR) and webhook (HMAC) routes.
    { logger: false, rawBody: true },
  );

  // Keep the production web surface on Fastify's streaming path. Compression
  // applies to regular JSON/static replies; hijacked SSE/download responses
  // deliberately bypass onSend hooks and retain their streaming semantics.
  const fastify = app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
  await fastify.register(fastifyCompress, { global: true, encodings: ["br", "gzip"] });
  if (cfg.webRoot !== undefined) {
    await fastify.register(fastifyStatic, {
      root: cfg.webRoot,
      serve: false,
      etag: true,
      lastModified: true,
      setHeaders(reply, filePath) {
        const immutable = filePath.includes("/assets/");
        reply.header("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
  }

  // Request id + structured completion logging (runs before routes; covers
  // hijacked download/SSE responses too). Added before listen/init.
  // Cast: Nest's platform-fastify and our direct fastify dep can resolve to
  // slightly different 4.x types; both are the same runtime instance.
  attachRequestObservability(fastify, cfg.logger ?? silentLogger);

  return { app, info, reload, shutdown: async () => { deliveryReconciler.stop(); statusReporter.stop(); installationReconciler.stop(); memberSyncReconciler.stop(); commitBackfillReconciler.stop(); await app.close(); await execShutdown(); await notifier.close?.(); } };
}
