#!/usr/bin/env node
/**
 * Deployable execution worker (CP-0011): a long-lived daemon that claims queued
 * runs from a shared `state.db` and executes them, using the versioned worker
 * protocol — it advertises its protocol on registration and refuses to
 * claim (exiting non-zero) if the control plane speaks an incompatible one, so
 * an orchestrator restarts/alerts instead of running a worker that silently
 * mis-handles the run/event protocol.
 *
 * Scale horizontally: run `flowwright-server` with delegated workers
 * plus any number of these pointed at the same FW_DATA_DIR.
 *
 * Config: FW_DATA_DIR, FW_WORKERS/FW_CONCURRENCY, FW_WORKER_LABELS,
 * FW_POLICY_FILE, FW_SECRET_KEY, FW_LOG_LEVEL.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "@flowwright/store-postgres";
import { openArtifactStore, openCacheStore, openLogStore, proxyRequestHandler } from "@flowwright/store-s3";
import { createOutboundContext } from "@flowwright/outbound-network";
import { buildCredentialProviderRegistry, configFilePath, withNotificationOutbox, createDefaultProviderRegistry, createWorkerPool, createLogger, loadSecretKey, loadWorkerConfigFile, parsePolicy, resolveEffectiveProxy, resolveWorkerProxy, resolveSecretRef, type CheckoutMinter } from "@flowwright/control-plane";
import type { Policy } from "@flowwright/core";
import { mergeWorkerConfigFile, parseWorkerConfig } from "./config.js";
import { setUpDocker } from "./docker-setup.js";
import { setUpKubernetes } from "./k8s-setup.js";

const VERSION = "0.1.0";
const WORKER_CONFIG_FILE = "flowwright.worker.yaml";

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

async function main(): Promise<void> {
  if (await reexecWithSqliteIfNeeded()) return;

  const base = parseWorkerConfig(process.env, process.cwd());
  // Configuration-as-code: a worker config file (if present) is authoritative over
  // env. It lives in the data dir, so its path is known from env/flag first.
  const cfgPath = configFilePath(process.env, process.cwd(), base.dataDir, WORKER_CONFIG_FILE);
  const loaded = loadWorkerConfigFile(cfgPath);
  if (!loaded.ok) {
    process.stderr.write(`config: ${loaded.error.error}\n`);
    process.exit(1);
  }
  const config = loaded.value !== null ? mergeWorkerConfigFile(base, loaded.value, process.cwd()) : base;
  // Daemon-log redaction: outbound proxy secrets, pushed once resolved.
  const daemonSecrets: string[] = [];
  const logger = createLogger({
    level: config.logLevel,
    write: (line) => {
      let out = line;
      for (const s of daemonSecrets) if (s !== "") out = out.split(s).join("***");
      process.stderr.write(out);
    },
  });

  // Database backend: Postgres when configured (env wins, else the
  // config file's `database.url` indirection), otherwise the shared local SQLite
  // `state.db` (which must already exist — the control plane owns it).
  let databaseUrl = process.env.FW_DATABASE_URL?.trim() || undefined;
  if (databaseUrl === undefined && loaded.value?.database?.url !== undefined) {
    const r = resolveSecretRef(loaded.value.database.url, process.env);
    if (!r.ok) {
      logger.error("config", { msg: `database.url: ${r.error.error}` });
      process.exit(1);
    }
    databaseUrl = r.value;
  }
  const dbPath = join(config.dataDir, "state.db");
  if (databaseUrl === undefined && !existsSync(dbPath)) {
    logger.error("no-state", { msg: `no state.db at ${dbPath} — point FW_DATA_DIR at the control plane's data directory` });
    process.exit(1);
  }

  // A policy is a security control, so it is validated rather than cast: a
  // misspelled rule that parsed and enforced nothing is worse than no policy,
  // because the operator believes they are covered.
  let policy: Policy = {};
  let rawPolicy: unknown;
  if (config.inlinePolicy !== undefined) {
    rawPolicy = config.inlinePolicy;
  } else if (config.policyFile !== undefined) {
    if (!existsSync(config.policyFile)) {
      logger.error("policy-missing", { policyFile: config.policyFile });
      process.exit(1);
    }
    try {
      rawPolicy = JSON.parse(readFileSync(config.policyFile, "utf8"));
    } catch (err) {
      logger.error("policy-invalid", { msg: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    }
  }
  if (rawPolicy !== undefined) {
    const parsed = parsePolicy(rawPolicy);
    if (!parsed.ok) {
      logger.error("policy-invalid", { msg: parsed.error.error, ...(config.policyFile !== undefined ? { policyFile: config.policyFile } : {}) });
      process.exit(1);
    }
    // Validated above; the cast is only `exactOptionalPropertyTypes` variance —
    // zod infers `field?: T | undefined` where `Policy` has `field?: T`, and an
    // absent key stays absent in zod's output rather than becoming `undefined`.
    policy = parsed.value as Policy;
  }

  const store = withNotificationOutbox(
    await openStore({
      ...(databaseUrl !== undefined ? { databaseUrl } : {}),
      sqlitePath: dbPath,
      ...(loaded.value?.database?.poolMax !== undefined ? { poolMax: loaded.value.database.poolMax } : {}),
      ...(loaded.value?.database?.statementTimeoutMs !== undefined ? { statementTimeoutMs: loaded.value.database.statementTimeoutMs } : {}),
    }),
    { log: (msg) => logger.error("notifications", { msg }) },
  );
  const secretKey = loadSecretKey(config.dataDir, process.env.FW_SECRET_KEY);

  // Effective outbound transport: the central fleet default, with this
  // worker's local override (inherit/disabled/custom) applied. Fails closed if a
  // custom/inherited proxy password can't be resolved.
  const resolveRef = (ref: Parameters<typeof resolveSecretRef>[0]): string | undefined => {
    const r = resolveSecretRef(ref, process.env);
    return r.ok ? r.value : undefined;
  };
  const centralProxyRow = await store.getOutboundProxy();
  const centralProxy = resolveEffectiveProxy(centralProxyRow, secretKey);
  const outbound = createOutboundContext(resolveWorkerProxy(loaded.value?.network?.outboundProxy, centralProxy, resolveRef));
  daemonSecrets.push(...outbound.redactionSecrets);
  if (outbound.enabled) logger.info("outbound.proxy", { msg: "outbound proxy is active for platform egress" });
  // Report the mode + active revision so the fleet view flags stale workers.
  const proxyMode = loaded.value?.network?.outboundProxy?.mode ?? "inherit";
  const proxyRevision = proxyMode === "inherit" ? (centralProxyRow?.revision ?? null) : null;

  // External credential providers: builtin/env/file always, plus Vault
  // when configured. Misconfiguration falls back to defaults rather than crashing.
  let credentialProviders;
  try {
    credentialProviders = buildCredentialProviderRegistry(loaded.value?.credentialProviders, (ref) => resolveRef(ref as Parameters<typeof resolveSecretRef>[0]), { fetch: outbound.fetch });
  } catch (err) {
    logger.error("credential-providers-invalid", { msg: err instanceof Error ? err.message : String(err) });
    credentialProviders = createDefaultProviderRegistry();
  }

  // Present a worker identity <name, token> at registration to earn the
  // identity's server-assigned trusted labels. Token via FW_WORKER_TOKEN (direct)
  // or the config file's `identity.token` indirection — never a literal in the file.
  let identity: { name: string; token: string } | undefined;
  if (config.identityName !== undefined) {
    let token = process.env.FW_WORKER_TOKEN;
    const ref = loaded.value?.identity?.token;
    if ((token === undefined || token === "") && ref !== undefined) {
      const r = resolveSecretRef(ref as Parameters<typeof resolveSecretRef>[0], process.env);
      if (!r.ok) {
        logger.error("worker-identity-token-invalid", { msg: r.error });
        store.close();
        process.exit(1);
      }
      token = r.value;
    }
    if (token === undefined || token === "") {
      logger.error("worker-identity-token-missing", { msg: `worker identity "${config.identityName}" set but no token (FW_WORKER_TOKEN or identity.token)` });
      store.close();
      process.exit(1);
    }
    identity = { name: config.identityName, token };
  }

  // Artifact storage: must match the server's. S3 when a bucket is
  // configured (env wins, else the config file's `artifacts.s3`), else filesystem.
  const s3cfg = loaded.value?.artifacts?.s3;
  const s3Bucket = process.env.FW_ARTIFACTS_S3_BUCKET?.trim() || s3cfg?.bucket;
  let artifactStore: ReturnType<typeof openArtifactStore> | undefined;
  let logStore: ReturnType<typeof openLogStore> | undefined;
  let cacheStore: ReturnType<typeof openCacheStore> | undefined;
  if (s3Bucket) {
    let credentials: { accessKeyId: string; secretAccessKey: string } | undefined;
    if (s3cfg?.accessKeyId !== undefined && s3cfg?.secretAccessKey !== undefined) {
      const ak = resolveSecretRef(s3cfg.accessKeyId, process.env);
      const sk = resolveSecretRef(s3cfg.secretAccessKey, process.env);
      if (!ak.ok || !sk.ok) {
        logger.error("config", { msg: `artifacts.s3 credentials: ${ak.ok ? (sk.ok ? "" : sk.error.error) : ak.error.error}` });
        process.exit(1);
      }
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

  // Provider-triggered runs mint a short-lived read-only checkout token from the
  // control plane (the provider App key / OAuth secret stays on the server, never
  // reaches this worker). Needs the server URL + this worker's enrolled identity;
  // without either, provider runs clone the branch tip tokenless.
  let mintCheckout: CheckoutMinter | undefined;
  if (config.serverUrl !== undefined && identity !== undefined) {
    mintCheckout = buildHttpCheckoutMinter(config.serverUrl, identity, outbound.fetch, (msg) => logger.info("source-control.checkout", { msg }));
  } else {
    logger.info("source-control.checkout", { msg: "no server url or worker identity — provider runs clone branch tip tokenless" });
  }

  // Container execution: probe Docker, log into any private registries, and build
  // the DockerExecutor. When enabled the worker advertises the `docker` capability
  // so container plans route here; `mode: required` with no daemon is fatal.
  const docker = setUpDocker(config.docker, config.dataDir, process.env, (event, msg) => logger.info(event, { msg }));
  if (docker.fatal !== undefined) {
    logger.error("docker-required", { msg: docker.fatal });
    store.close();
    process.exit(4);
  }
  // Kubernetes execution: opt-in pod-per-stage executor. Docker takes
  // precedence — when both are enabled, kubernetes is not started.
  const k8s = await setUpKubernetes(config.kubernetes, docker.executor !== undefined, (event, msg) => logger.info(event, { msg }));
  if (k8s.fatal !== undefined) {
    logger.error("kubernetes-required", { msg: k8s.fatal });
    store.close();
    process.exit(4);
  }
  const executor = docker.executor ?? k8s.executor;
  const capabilities = [...config.capabilities, ...docker.capabilities, ...k8s.capabilities];

  // Env-only ops knob: shortens lease → faster crash recovery, more DB churn.
  // Not in the config file; default 60s lives in createWorkerPool.
  const leaseMs = Number(process.env.FW_LEASE_MS);
  const pool = createWorkerPool({
    store,
    logsRoot: join(config.dataDir, "runs"),
    concurrency: config.concurrency,
    ...(Number.isFinite(leaseMs) && leaseMs > 0 ? { leaseMs } : {}),
    env: process.env as Record<string, string>,
    policy,
    credentialProviders,
    ...(executor !== undefined ? { executor } : {}),
    ...(mintCheckout !== undefined ? { mintCheckout } : {}),
    ...(outbound.enabled ? { gitProxyEnv: outbound.gitProxyEnv } : {}),
    proxyMode,
    proxyRevision,
    version: VERSION,
    log: (line) => logger.info("worker", { line }),
    ...(secretKey !== undefined ? { secretKey } : {}),
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(logStore !== undefined ? { logStore } : {}),
    ...(cacheStore !== undefined ? { cacheStore } : {}),
    ...(config.labels.length > 0 ? { labels: config.labels } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(identity !== undefined ? { identity } : {}),
  });

  if (!(await pool.start())) {
    // refused — incompatible worker/server protocol. Fail fast.
    logger.error("incompatible-protocol", { msg: "worker/server protocol mismatch — upgrade this worker to match the control plane" });
    store.close();
    process.exit(3);
  }
  logger.info("started", {
    workerId: pool.workerId,
    concurrency: config.concurrency,
    version: VERSION,
    ...(config.labels.length > 0 ? { labels: config.labels } : {}),
  });

  // The pool's timers are unref'd (so embedding it never blocks a host); this
  // daemon owns its lifetime, so hold the event loop open until a signal arrives.
  const keepAlive = setInterval(() => {}, 1 << 30);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(keepAlive);
    logger.info("shutdown", { signal });
    void (async () => {
      try {
        await pool.stop(); // cancels active runs, deregisters from the inventory
        await outbound.shutdown();
      } finally {
        store.close();
        logger.info("stopped");
        process.exit(0);
      }
    })();
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => shutdown(sig));
}

/** Fetch a short-lived checkout token from the control plane for a provider run.
 * The worker holds no provider App key — the server mints and returns the token,
 * authenticated by this worker's enrollment identity. Returns null (⇒ tokenless
 * branch-tip clone) when unconfigured or on any server error. */
function buildHttpCheckoutMinter(serverUrl: string, identity: { name: string; token: string }, fetchImpl: typeof fetch, log: (msg: string) => void): CheckoutMinter {
  const base = serverUrl.replace(/\/+$/, "");
  return async (run) => {
    try {
      const res = await fetchImpl(`${base}/api/internal/runs/${encodeURIComponent(run.id)}/checkout-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${identity.token}`, "x-worker-name": identity.name },
      });
      if (!res.ok) {
        log(`checkout credential unavailable: server returned ${res.status}`);
        return null;
      }
      const body = (await res.json()) as { token?: unknown; username?: unknown };
      if (typeof body.token !== "string") return null;
      return { token: body.token, ...(typeof body.username === "string" ? { username: body.username } : {}) };
    } catch (e) {
      log(`checkout credential unavailable: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
