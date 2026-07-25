#!/usr/bin/env node
/**
 * Deployable control-plane server (CP-0010): the composition root for running
 * FlowWright as a long-lived daemon (e.g. a container), separate from the `flow`
 * CLI. It reads config from the environment, opens the store (running schema
 * migrations), composes the NestJS control-plane host via {@link createNestHost},
 * and serves HTTP with graceful shutdown on SIGTERM/SIGINT.
 *
 * Config: PORT/FW_SERVER_PORT, FW_DATA_DIR, FW_WORKERS, FW_WEBHOOK_SECRET,
 * FW_SECRET_KEY, FW_METRICS_TOKEN, FW_LOG_LEVEL.
 */
import "reflect-metadata";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildEmailFromRow } from "./notifications/smtp-adapter.js";
import { fileURLToPath } from "node:url";
import { openStore } from "@flowwright/store-postgres";
import { openArtifactStore, openCacheStore, openLogStore, proxyRequestHandler } from "@flowwright/store-s3";
import { createOutboundContext } from "@flowwright/outbound-network";
import {
  applyFileOperationalConfig,
  configFilePath,
  createLogger,
  effectiveAuthMode,
  effectiveConcurrency,
  effectiveLogLevel,
  hashPassword,
  hashToken,
  joinDefaultWorkspace,
  applySchedulingConfig,
  loadSecretKey,
  loadServerConfigFile,
  MetricsRegistry,
  newTemporaryPassword,
  parseRateLimit,
  parseRetentionPolicy,
  reconcileResources,
  reconcileOutboundProxy,
  reconcileSmtpConfig,
  type EmailRateLimits,
  resolveEffectiveProxy,
  resolveSecretRef,
  SourceControlProviderRegistry,
  type OperationalDefaults,
  type ProviderAdapterFactories,
  type ResolvedProviderAppConfig,
  type ServiceContext,
  withNotificationOutbox,
  newId,
  newSecretToken,
} from "@flowwright/control-plane";
import { operationalToUpdateConfig, parseUpdateConfigRequest } from "@flowwright/api-contract";
import { GitHubAppProvider } from "@flowwright/provider-github";
import { GitLabProvider } from "@flowwright/provider-gitlab";
import { mergeServerConfigFile, parseServerConfig } from "./config.js";
import { CONFIG_ACTOR } from "./config-runtime.js";
import { createNestHost } from "./host.js";
import { initialAdminPasswordPath } from "./auth/setup-file.js";

const SERVER_CONFIG_FILE = "flowwright.server.yaml";

// Read from the package's own package.json so /api/health tracks the changeset
// bump automatically (dist/main.js → ../package.json is the package root).
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string })
  .version;

/** node:sqlite is flag-gated before Node 24. Re-exec once with the flag if the
 * runtime doesn't expose it, forwarding signals so shutdown stays graceful. */
async function reexecWithSqliteIfNeeded(): Promise<boolean> {
  const available = await import("node:sqlite").then(() => true, () => false);
  if (available || process.env.FW_SQLITE_REEXEC) return false;
  const child = spawn(
    process.execPath,
    ["--experimental-sqlite", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: "inherit", env: { ...process.env, FW_SQLITE_REEXEC: "1" } },
  );
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => { if (!child.killed) child.kill(sig); });
  }
  await new Promise<void>((res) => child.on("exit", (code) => { process.exitCode = code ?? 0; res(); }));
  return true;
}

/** Built web app shipped alongside this server (apps/server/dist → apps/web/dist). */
function findWebRoot(): string | undefined {
  const candidate = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  return existsSync(join(candidate, "index.html")) ? candidate : undefined;
}

async function main(): Promise<void> {
  if (await reexecWithSqliteIfNeeded()) return;

  const base = parseServerConfig(process.env, process.cwd());
  // Configuration-as-code: a config file (if present) is authoritative over env.
  // It lives in the data dir, so its path is known from env/flag before it's read.
  const cfgPath = configFilePath(process.env, process.cwd(), base.dataDir, SERVER_CONFIG_FILE);
  const loaded = loadServerConfigFile(cfgPath);
  if (!loaded.ok) {
    process.stderr.write(`config: ${loaded.error.error}\n`);
    process.exit(1);
  }
  const file = loaded.value;
  let config = base;
  if (file !== null) {
    const merged = mergeServerConfigFile(base, file, process.env);
    if (!merged.ok) {
      process.stderr.write(`config: ${merged.error.error}\n`);
      process.exit(1);
    }
    config = merged.value;
  }

  // Database backend: Postgres when a URL is configured (env wins, else
  // the config file's `database.url` indirection), otherwise the local SQLite
  // store. The URL is a secret, so the file form is a `{ fromEnv }`/`{ fromFile }`
  // reference resolved here.
  let databaseUrl = process.env.FW_DATABASE_URL?.trim() || undefined;
  if (databaseUrl === undefined && file?.database?.url !== undefined) {
    const r = resolveSecretRef(file.database.url, process.env);
    if (!r.ok) {
      process.stderr.write(`config: database.url: ${r.error.error}\n`);
      process.exit(1);
    }
    databaseUrl = r.value;
  }

  // Artifact storage: S3 when a bucket is configured (env wins, else the
  // config file's `artifacts.s3`), otherwise local filesystem. Credentials use
  // `{ fromEnv }`/`{ fromFile }` indirection, or fall back to the AWS default chain.
  // S3 store construction is deferred until after the outbound proxy is resolved
  // Startup order: the S3 client must be built with the proxy-aware
  // request handler. Declared here so they stay in scope for the host below.
  const s3cfg = file?.artifacts?.s3;
  const s3Bucket = process.env.FW_ARTIFACTS_S3_BUCKET?.trim() || s3cfg?.bucket;
  let artifactStore: ReturnType<typeof openArtifactStore> | undefined;
  let logStore: ReturnType<typeof openLogStore> | undefined;
  let cacheStore: ReturnType<typeof openCacheStore> | undefined;

  // Open the store first so runtime-editable settings (log level, concurrency)
  // can seed from a persisted override before anything is constructed.
  const store = withNotificationOutbox(
    await openStore({
      ...(databaseUrl !== undefined ? { databaseUrl } : {}),
      sqlitePath: join(config.dataDir, "state.db"),
      ...(file?.database?.poolMax !== undefined ? { poolMax: file.database.poolMax } : {}),
      ...(file?.database?.statementTimeoutMs !== undefined ? { statementTimeoutMs: file.database.statementTimeoutMs } : {}),
    }),
  );
  const secretKey = loadSecretKey(config.dataDir, config.secretKey);
  const webRoot = findWebRoot();
  const rateLimit = parseRateLimit(process.env);
  const operationalDefaults: OperationalDefaults = {
    logLevel: config.logLevel,
    concurrency: config.workers,
    ...(rateLimit !== undefined ? { rateLimit } : {}),
  };

  // Apply the file's operational section into the store BEFORE the host reads its
  // effective values (no live objects exist yet — the host picks them up at
  // construction). The file is authoritative: it re-stamps the keys it declares.
  const bootCtx: ServiceContext = {
    store,
    logsRoot: join(config.dataDir, "runs"),
    env: process.env as Record<string, string>,
    genId: () => newId("srv", 5),
    secretKey,
    actor: CONFIG_ACTOR,
  };
  if (file !== null) {
    const opInput = operationalToUpdateConfig(file.operational ?? {});
    if (file.security?.authMode !== undefined) opInput.authMode = file.security.authMode;
    if (file.security?.mfaPolicy !== undefined) opInput.mfaPolicy = file.security.mfaPolicy;
    if (file.security?.registrationMode !== undefined) opInput.registrationMode = file.security.registrationMode;
    if (file.infra?.externalBaseUrl !== undefined) opInput.externalBaseUrl = file.infra.externalBaseUrl;
    const op = parseUpdateConfigRequest(opInput);
    if (op.ok) await applyFileOperationalConfig(bootCtx, op.value, {}, operationalDefaults);
  }

  // Daemon-log redaction: the outbound proxy's secrets are pushed here
  // once resolved, and every log line is scrubbed of them before it is written.
  const daemonSecrets: string[] = [];
  const redactLine = (line: string): string => {
    let out = line;
    for (const s of daemonSecrets) if (s !== "") out = out.split(s).join("***");
    return out;
  };
  const logger = createLogger({
    level: await effectiveLogLevel(store, config.logLevel),
    write: (line) => process.stderr.write(redactLine(line)),
  });
  // The effective auth mode reflects any file/UI override applied above.
  const authMode = await effectiveAuthMode(store, config.authMode);
  if (file === null) logger.info("config.file", { msg: "no config file found — create one for configuration-as-code (or set FW_CONFIG_FILE)", path: cfgPath });
  else logger.info("config.file", { msg: "loaded config file", path: cfgPath });

  // Secure by default: unless auth is explicitly disabled, a server with no users
  // bootstraps a first admin so it never silently runs open.
  if (authMode !== "disabled" && (await store.countUsers()) === 0) {
    const token = newSecretToken("fw_", 24, "hex");
    const password = newTemporaryPassword();
    const adminId = newId("usr", 4);
    const createdAt = Date.now();
    await store.addUser({
      id: adminId,
      name: "admin",
      tokenHash: hashToken(token),
      passwordHash: hashPassword(password),
      forcePasswordChange: true,
      role: "admin",
      createdAt,
    });
    await joinDefaultWorkspace(bootCtx, adminId, "admin", createdAt);
    // Also drop the temp password in a 0600 file so operators can `cat` it instead of
    // scraping logs; the onboarding endpoint deletes it once setup completes.
    const pwPath = initialAdminPasswordPath(config.dataDir);
    try {
      writeFileSync(pwPath, `${password}\n`, { mode: 0o600 });
    } catch (err) {
      logger.warn("auth.bootstrap", { msg: "could not write the initial admin password file", path: pwPath, error: String(err) });
    }
    logger.warn("auth.bootstrap", {
      msg: "no users existed, so a first admin was created (auth is secure by default); complete first-run setup in the web UI with this temporary password (also saved to the file below), or set FW_AUTH=disabled for an open server",
      user: "admin",
      temporaryPassword: password,
      passwordFile: pwPath,
    });
  } else if (authMode === "disabled") {
    logger.warn("auth.disabled", { msg: "auth is disabled — anyone with network access can run commands and change projects; all users are implicit admins and stored tokens are ignored" });
  }

  // Reconcile declarative resources (projects/users/secrets) from the file. Runs
  // after the bootstrap admin so a baseline admin always exists first.
  if (file !== null) {
    // Fleet-aware scheduling: stamp specialized-set + pool quotas into meta.
    await applySchedulingConfig(store, file.scheduling);
    const report = await reconcileResources(bootCtx, file.resources, process.env, logger);
    if (report.projectsCreated + report.projectsUpdated + report.usersCreated + report.usersUpdated + report.projectsPruned + report.usersPruned + report.workersCreated + report.workersUpdated + report.workersPruned > 0) {
      logger.info("config.reconcile", {
        projectsCreated: report.projectsCreated,
        projectsUpdated: report.projectsUpdated,
        projectsPruned: report.projectsPruned,
        usersCreated: report.usersCreated,
        usersUpdated: report.usersUpdated,
        usersPruned: report.usersPruned,
        workersCreated: report.workersCreated,
        workersUpdated: report.workersUpdated,
        workersPruned: report.workersPruned,
      });
    }
    for (const w of report.warnings) logger.warn("config.reconcile.warning", { msg: w });
  }

  // Outbound proxy: reconcile the file-declared fleet default into central
  // state, or disable a previously file-managed proxy whose declaration was removed.
  // Runs regardless of whether a file exists so removal is honored. An enabled proxy
  // with an unresolvable password throws here — the server fails closed rather than
  // booting with a silently-direct egress path.
  await reconcileOutboundProxy(bootCtx, file?.infra?.outboundProxy, process.env);

  // SMTP/email: reconcile the file-declared channel into the DB `smtp_config`
  // row (source:"file", read-only in the UI), or hand control back to the UI when
  // a prior file declaration is removed. Admins otherwise manage it live from the
  // web UI. An enabled channel with an unresolvable password throws here (fail-closed).
  await reconcileSmtpConfig(bootCtx, file?.notifications?.email, process.env);

  // Resolve the effective outbound transport from the now-reconciled proxy
  // row. An enabled proxy whose password can't be decrypted throws here (fail-closed).
  // Register its secrets with the daemon-log redactor before any client can log them.
  // The shared metrics registry lets outbound counters reach `/api/metrics`.
  const metrics = new MetricsRegistry();
  const outbound = createOutboundContext(resolveEffectiveProxy(await store.getOutboundProxy(), secretKey), {
    onResult: (route, ok, category) => metrics.recordOutbound(route, ok, category),
  });
  daemonSecrets.push(...outbound.redactionSecrets);
  if (outbound.enabled) logger.info("outbound.proxy", { msg: "outbound proxy is active for platform egress" });

  // Now build the S3 stores with the proxy-aware request handler.
  if (s3Bucket) {
    let credentials: { accessKeyId: string; secretAccessKey: string } | undefined;
    if (s3cfg?.accessKeyId !== undefined && s3cfg?.secretAccessKey !== undefined) {
      const ak = resolveSecretRef(s3cfg.accessKeyId, process.env);
      if (!ak.ok) { process.stderr.write(`config: artifacts.s3.accessKeyId: ${ak.error.error}\n`); process.exit(1); }
      const sk = resolveSecretRef(s3cfg.secretAccessKey, process.env);
      if (!sk.ok) { process.stderr.write(`config: artifacts.s3.secretAccessKey: ${sk.error.error}\n`); process.exit(1); }
      credentials = { accessKeyId: ak.value, secretAccessKey: sk.value };
    }
    const endpoint = process.env.FW_ARTIFACTS_S3_ENDPOINT?.trim() || s3cfg?.endpoint;
    const s3Destination = endpoint ?? `https://s3.${s3cfg?.region ?? "us-east-1"}.amazonaws.com`;
    const requestHandler = proxyRequestHandler(outbound.nodeAgents(s3Destination));
    const sel = {
      s3: {
        bucket: s3Bucket,
        ...(endpoint !== undefined ? { endpoint } : {}),
        ...(s3cfg?.region !== undefined ? { region: s3cfg.region } : {}),
        ...(s3cfg?.forcePathStyle !== undefined ? { forcePathStyle: s3cfg.forcePathStyle } : {}),
        ...(s3cfg?.prefix !== undefined ? { prefix: s3cfg.prefix } : {}),
        ...(credentials !== undefined ? { credentials } : {}),
        ...(requestHandler !== undefined ? { requestHandler } : {}),
      },
      filesystemRoot: join(config.dataDir, "runs"),
    };
    artifactStore = openArtifactStore(sel);
    logStore = openLogStore(sel);
    cacheStore = openCacheStore(sel);
  }

  // Source-control provider registry. Provider *apps* (GitHub App / GitLab
  // OAuth app) are admin-managed DB config, not config-as-code: the host builds the
  // registry from the DB at boot and rebuilds it on every admin write. main.ts only
  // supplies the empty registry + the app-layer adapter factories (control-plane
  // stays SDK-free). The external base URL (never derived from request headers) must
  // be an absolute http(s) URL — provider callback/webhook URLs derive from it.
  const providerRegistry = new SourceControlProviderRegistry();
  const providerFactories = buildProviderFactories(outbound.fetch);
  const externalBaseUrl = resolveExternalBaseUrl(file?.infra?.externalBaseUrl);

  // Email channel: DB-backed (admin-editable), reconciled above.
  // Build the initial transport from the effective `smtp_config` row; `buildEmailFromRow`
  // is also handed to the host so admin edits hot-apply without a restart. The SMTP
  // transport (nodemailer) lives here so control-plane stays SMTP-free.
  const smtpRow = await store.getSmtpConfig();
  const emailApply = buildEmailFromRow(smtpRow, secretKey);
  const email =
    emailApply?.adapter !== undefined
      ? {
          adapter: emailApply.adapter,
          externalBaseUrl: emailApply.externalBaseUrl ?? "",
          ...(emailApply.maxAttempts !== undefined ? { maxAttempts: emailApply.maxAttempts } : {}),
          ...(smtpRow?.rateLimitsJson != null ? { rateLimits: JSON.parse(smtpRow.rateLimitsJson) as EmailRateLimits } : {}),
        }
      : undefined;
  if (email !== undefined) logger.info("notifications", { msg: `email channel enabled via ${smtpRow!.host}:${smtpRow!.port}` });

  const host = await createNestHost({
    store,
    ...(email !== undefined ? { email } : {}),
    buildEmailAdapter: (row) => buildEmailFromRow(row, secretKey),
    // Workspace webhook channels ride the outbound (proxy-aware) fetch.
    webhooks: { fetch: outbound.fetch, secretKey, ...(externalBaseUrl !== undefined ? { externalBaseUrl } : {}) },
    providerRegistry,
    providerFactories,
    ...(externalBaseUrl !== undefined ? { externalBaseUrl } : {}),
    ...(databaseUrl !== undefined ? { databaseUrl } : {}),
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(logStore !== undefined ? { logStore } : {}),
    ...(cacheStore !== undefined ? { cacheStore } : {}),
    ...(outbound.enabled ? { gitProxyEnv: outbound.gitProxyEnv } : {}),
    metrics,
    logsRoot: join(config.dataDir, "runs"),
    cwd: process.cwd(),
    env: process.env as Record<string, string>,
    workers: await effectiveConcurrency(store, config.workers),
    // Env-only ops knob (lease + reaper interval). Default 60s.
    ...(Number.isFinite(Number(process.env.FW_LEASE_MS)) && Number(process.env.FW_LEASE_MS) > 0 ? { leaseMs: Number(process.env.FW_LEASE_MS) } : {}),
    secretKey,
    version: VERSION,
    logger,
    authMode: config.authMode,
    mfaPolicy: config.mfaPolicy,
    registrationMode: config.registrationMode,
    retention: parseRetentionPolicy(process.env),
    configFilePath: cfgPath,
    operationalDefaults,
    port: config.port,
    portFromFile: file?.infra?.port !== undefined,
    dataDir: config.dataDir,
    log: (line) => logger.info("server", { line }),
    ...(rateLimit !== undefined ? { rateLimit } : {}),
    ...(config.webhookSecret !== undefined ? { webhookSecret: config.webhookSecret } : {}),
    ...(config.metricsToken !== undefined ? { metricsToken: config.metricsToken } : {}),
    ...(webRoot !== undefined ? { webRoot } : {}),
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`shutdown: ${signal}\n`);
    void (async () => {
      try {
        await host.shutdown();
        await outbound.shutdown();
      } finally {
        store.close();
        process.stdout.write("stopped\n");
        process.exit(0);
      }
    })();
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => shutdown(sig));

  // SIGHUP reloads the config file: operational knobs + resources are applied live;
  // infra/security changes are reported as restart-required. A bad file is logged
  // and the prior config is kept (never crashes the running server).
  process.on("SIGHUP", () => {
    void (async () => {
      const result = await host.reload();
      if (result.ok) {
        logger.info("config.reload", { operational: result.operationalApplied, restartRequired: result.restartRequired, ...(result.reconcile ? { warnings: result.reconcile.warnings.length } : {}) });
        if (result.restartRequired.length > 0) logger.warn("config.reload.restart", { msg: "these config fields changed but apply only after a restart", fields: result.restartRequired });
      }
    })();
  });

  await host.app.listen(config.port, "0.0.0.0");
  process.stdout.write(
    `listening on :${config.port} (version ${VERSION}, workers ${host.info.concurrency}, scheduled ${host.info.scheduled}` +
      `${host.info.recovered > 0 ? `, recovered ${host.info.recovered}` : ""})\n`,
  );
}

/** Validate the configured public base URL: absolute http(s)
 * only. Returns the normalized origin+path, or undefined when unset. Throws on a
 * malformed or unsafe (non-http) value so a misconfiguration fails fast rather
 * than silently deriving webhook/callback URLs from request headers later. */
function resolveExternalBaseUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`infra.externalBaseUrl is not a valid URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`infra.externalBaseUrl must be an http(s) URL: ${value}`);
  }
  return url.toString().replace(/\/$/, "");
}

/** App-layer adapter constructors keyed by provider name. The control
 * plane injects these to build the registry from DB config without importing a
 * provider SDK. Each returns null when the resolved config lacks required fields
 * (so a half-configured provider stays unregistered rather than throwing). */
export function buildProviderFactories(fetchImpl?: typeof fetch): ProviderAdapterFactories {
  const proxyFetch = fetchImpl !== undefined ? { fetch: fetchImpl } : {};
  return {
    github: (c: ResolvedProviderAppConfig) => {
      if (c.appId === undefined || c.appSlug === undefined || c.privateKey === undefined || c.webhookSecret === undefined) return null;
      return new GitHubAppProvider({
        appId: c.appId,
        appSlug: c.appSlug,
        privateKey: c.privateKey,
        webhookSecret: c.webhookSecret,
        ...(c.clientId !== undefined ? { clientId: c.clientId } : {}),
        ...(c.clientSecret !== undefined ? { clientSecret: c.clientSecret } : {}),
        ...(c.accountRedirectUri !== undefined ? { accountRedirectUri: c.accountRedirectUri } : {}),
        ...(c.baseUrl !== undefined ? { baseUrl: c.baseUrl } : {}),
        ...proxyFetch,
      });
    },
    gitlab: (c: ResolvedProviderAppConfig) => {
      if (c.clientId === undefined || c.clientSecret === undefined || c.redirectUri === undefined) return null;
      return new GitLabProvider({
        clientId: c.clientId,
        clientSecret: c.clientSecret,
        redirectUri: c.redirectUri,
        ...(c.accountRedirectUri !== undefined ? { accountRedirectUri: c.accountRedirectUri } : {}),
        ...(c.baseUrl !== undefined ? { baseUrl: c.baseUrl } : {}),
        ...proxyFetch,
      });
    },
  };
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
