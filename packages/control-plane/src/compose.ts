/**
 * Control-plane composition root (CP-0010).
 *
 * Wires an opened {@link RunStore} into the framework-independent execution
 * plane: worker queue, cron scheduler, and retention GC. The Nest host owns the
 * HTTP listener and process lifecycle; this package owns the shared execution
 * behavior.
 */
import type { Policy } from "@flowwright/core";
import type { ArtifactStore, CacheStore, LogStore, RunStore } from "@flowwright/runtime";
import { WORKER_PROTOCOL_VERSION } from "@flowwright/api-contract";
import { createRunQueue, type RunQueue } from "./queue.js";
import { createLocalCheckoutMinter } from "./source-control/checkout-minter.js";
import { createScheduler } from "./scheduler.js";
import { runGc, type RetentionPolicy } from "./gc.js";
import { startNotificationDispatcher } from "./notifications.js";
import { startWorkerHealthSweep } from "./worker-health.js";
import { startEmailDeliveryWorker, type EmailDeliveryAdapter } from "./notifications-email.js";
import type { RateLimitOptions } from "./rate-limit.js";
import type { Logger } from "./logger.js";
import type { AuthMode } from "./auth.js";
import type { SourceControlProviderRegistry } from "./source-control/provider-adapter.js";

export interface ControlPlaneConfig {
  store: RunStore;
  /** Email channel: presence enables delivery-row enqueue + the send worker. */
  email?: { adapter: EmailDeliveryAdapter; externalBaseUrl: string; maxAttempts?: number; rateLimits?: import("./notifications-email.js").EmailRateLimits };
  /** Workspace webhook channels: proxy-aware fetch + the URL decryption key. */
  webhooks?: { fetch: typeof globalThis.fetch; secretKey: Buffer; externalBaseUrl?: string };
  /** Directory for per-run logs (e.g. `<dataDir>/runs`). */
  logsRoot: string;
  cwd?: string;
  env?: Record<string, string>;
  policy?: Policy;
  /** Auth behavior: infer from configured identities, force open, or require identity. */
  authMode?: AuthMode;
  /** Shared secret for inbound provider webhooks. */
  webhookSecret?: string;
  /** Worker pool concurrency (0 delegates execution to `flow worker`). Default 2. */
  workers?: number;
  /** Run-lease duration + reaper interval (ms). Default 60s. Shorter = faster
   * crash recovery, more DB churn. An ops/test knob (env `FW_LEASE_MS`). */
  leaseMs?: number;
  /** Key to encrypt/decrypt stored credentials. */
  secretKey?: Buffer;
  /** Directory of the built web app. */
  webRoot?: string;
  /** Structured logger for request/run correlation. */
  logger?: Logger;
  /** Server build version (surfaced by the health endpoint). */
  version?: string;
  /** Where artifact bytes live. Default: filesystem under `logsRoot`. */
  artifactStore?: ArtifactStore;
  /** Where per-stage logs live. Default: filesystem under `logsRoot`. */
  logStore?: LogStore;
  /** Shared build cache. Default: filesystem cache under the data dir. */
  cacheStore?: CacheStore;
  /** Opt-in retention GC. When set, runs are pruned on a timer + at startup. */
  retention?: RetentionPolicy;
  /** GC sweep interval. Default 1h. */
  gcIntervalMs?: number;
  /** Opt-in per-client rate limit. */
  rateLimit?: RateLimitOptions;
  /** Source-control provider adapters: the in-process pool mints checkout
   * credentials for provider-triggered runs. */
  providerRegistry?: SourceControlProviderRegistry;
  /** Ephemeral Git proxy env builder for clone/fetch. */
  gitProxyEnv?: (repoUrl: string) => Record<string, string>;
  /** Human-facing progress lines from the queue/scheduler/GC. */
  log?: (line: string) => void;
}

export interface ControlPlaneInfo {
  concurrency: number;
  recovered: number;
  scheduled: number;
  webhooksEnabled: boolean;
}

/** Live email transport + delivery options, hot-swappable via {@link ExecutionPlane.applyEmail}. */
export interface EmailApplyConfig {
  adapter?: EmailDeliveryAdapter;
  externalBaseUrl?: string;
  maxAttempts?: number;
}

export interface ExecutionPlane {
  /** The worker queue runs/triggers are enqueued onto. */
  queue: RunQueue;
  /** Whether the email circuit breaker is currently open (metrics); undefined when email is off. */
  emailCircuitOpen?: () => boolean;
  /** Hot-swap the email transport on the running delivery worker (admin SMTP edit).
   * `undefined`/absent adapter disables email; rows then defer. */
  applyEmail(next: EmailApplyConfig): void;
  /** Stop the scheduler, GC timer, and drain the queue. Owns nothing else. */
  shutdown(): Promise<void>;
  info: ControlPlaneInfo;
}

/**
 * Wire the framework-independent execution infrastructure — worker queue (with
 * crash recovery), opt-in retention GC, and the cron scheduler — without any
 * HTTP. The Nest host and worker-oriented tests build on this, so queue,
 * scheduler, and GC behavior stay independent from the transport framework.
 */
export async function composeExecution(cfg: ControlPlaneConfig): Promise<ExecutionPlane> {
  // Declare the worker↔server protocol this control plane speaks  so any
  // worker against this store can detect and refuse an incompatible peer.
  await cfg.store.setMeta("server_protocol", String(WORKER_PROTOCOL_VERSION));

  const concurrency = cfg.workers ?? 2;
  const queue = createRunQueue({
    store: cfg.store,
    logsRoot: cfg.logsRoot,
    concurrency,
    env: cfg.env ?? {},
    policy: cfg.policy ?? {},
    labels: ["server"],
    ...(cfg.leaseMs !== undefined ? { leaseMs: cfg.leaseMs } : {}),
    ...(cfg.secretKey !== undefined ? { secretKey: cfg.secretKey } : {}),
    ...(cfg.artifactStore !== undefined ? { artifactStore: cfg.artifactStore } : {}),
    ...(cfg.logStore !== undefined ? { logStore: cfg.logStore } : {}),
    ...(cfg.cacheStore !== undefined ? { cacheStore: cfg.cacheStore } : {}),
    // The embedded pool mints checkout tokens in-process (the server holds the App key).
    ...(cfg.providerRegistry !== undefined
      ? { mintCheckout: createLocalCheckoutMinter({ store: cfg.store, providerRegistry: cfg.providerRegistry, ...(cfg.secretKey !== undefined ? { secretKey: cfg.secretKey } : {}) }) }
      : {}),
    ...(cfg.gitProxyEnv !== undefined ? { gitProxyEnv: cfg.gitProxyEnv } : {}),
    ...(cfg.log ? { log: cfg.log } : {}),
  });
  const recovered = await queue.recover();

  // The retention sweep always runs: *run* deletion stays opt-in (a policy with no
  // limits prunes no runs), but the 90-day notification prune rides the same sweep
  // and is not opt-in — gating the timer on a run policy left inbox rows with an
  // `expires_at` nothing ever enforced.
  let gcTimer: ReturnType<typeof setInterval> | undefined;
  {
    const policy = cfg.retention ?? {};
    const sweep = async (): Promise<void> => {
      try {
        const report = await runGc(cfg.store, cfg.logsRoot, policy, Date.now(), cfg.artifactStore, cfg.logStore);
        if (report.prunedRuns > 0) cfg.log?.(`gc: pruned ${report.prunedRuns} run(s), freed ${report.freedBytes} bytes`);
      } catch {
        /* GC failures must never take down the server */
      }
    };
    await sweep();
    gcTimer = setInterval(() => void sweep(), cfg.gcIntervalMs ?? 3_600_000);
    if ("unref" in gcTimer) (gcTimer as unknown as { unref: () => void }).unref();
  }

  // Fan the notification outbox out to per-user inboxes, then
  // enqueue + send email/webhook deliveries. Email enqueue is always on (SMTP is
  // admin-toggleable at runtime); rows only exist for opted-in, verified users and
  // simply defer until a transport is present, so nothing piles up when email is off.
  const notificationDispatcher = startNotificationDispatcher({
    store: cfg.store,
    now: Date.now,
    email: { enabled: true },
    ...(cfg.webhooks !== undefined ? { channels: { enabled: true } } : {}),
    ...(cfg.log ? { log: cfg.log } : {}),
  });
  // Always run the delivery worker so an admin can enable SMTP at runtime without
  // a restart. `emailDeps` is mutated in place by `applyEmail`; the worker reads
  // `adapter`/`externalBaseUrl`/`maxAttempts` from it fresh each pass.
  const emailDeps: import("./notifications-email.js").EmailWorkerDeps = {
    store: cfg.store,
    now: Date.now,
    externalBaseUrl: cfg.email?.externalBaseUrl ?? cfg.webhooks?.externalBaseUrl ?? "",
    ...(cfg.email !== undefined ? { adapter: cfg.email.adapter } : {}),
    ...(cfg.email?.maxAttempts !== undefined ? { maxAttempts: cfg.email.maxAttempts } : {}),
    ...(cfg.email?.rateLimits !== undefined ? { rateLimits: cfg.email.rateLimits } : {}),
    ...(cfg.webhooks !== undefined ? { webhooks: { fetch: cfg.webhooks.fetch, secretKey: cfg.webhooks.secretKey } } : {}),
    ...(cfg.log ? { log: cfg.log } : {}),
  };
  const emailWorker = startEmailDeliveryWorker(emailDeps);
  const applyEmail = (next: EmailApplyConfig): void => {
    if (next.adapter !== undefined) emailDeps.adapter = next.adapter;
    else delete emailDeps.adapter;
    if (next.externalBaseUrl !== undefined) emailDeps.externalBaseUrl = next.externalBaseUrl;
    if (next.maxAttempts !== undefined) emailDeps.maxAttempts = next.maxAttempts;
  };

  // Alert instance admins when a worker's heartbeat goes stale.
  const workerHealthSweep = startWorkerHealthSweep({ store: cfg.store, now: Date.now, ...(cfg.log ? { log: cfg.log } : {}) });

  const scheduler = createScheduler({
    store: cfg.store,
    trigger: (project) => void queue.enqueue(project, "schedule"),
    ...(cfg.log ? { log: (line: string) => cfg.log!(`▸ ${line}`) } : {}),
  });
  scheduler.start();
  const scheduled = (await cfg.store.listProjects()).filter((p) => p.schedule !== null).length;

  return {
    queue,
    emailCircuitOpen: emailWorker.circuitOpen,
    applyEmail,
    shutdown: async () => {
      if (gcTimer !== undefined) clearInterval(gcTimer);
      notificationDispatcher.stop();
      workerHealthSweep.stop();
      emailWorker.stop();
      scheduler.stop();
      await queue.stop();
    },
    info: { concurrency, recovered, scheduled, webhooksEnabled: cfg.webhookSecret !== undefined },
  };
}
