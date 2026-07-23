/**
 * Run queue facade over the shared, claimable run queue (the `runs` table).
 * Triggers (manual, webhook, cron) {@link RunQueue.enqueue} a job — which just
 * persists a `queued` row and wakes workers — and return immediately. Execution
 * happens in a {@link createWorkerPool}: N in-process claim-loops here, plus any
 * standalone `flow worker` processes claiming from the same store.
 *
 * Per-run event fan-out lets an SSE caller stream a run live *when this process
 * claims it*; runs executed by a remote worker are reflected by store polling.
 *
 * A pool with `concurrency: 0` is enqueue-only — the server delegates all
 * execution to external workers.
 */
import { newId } from "./ids.js";
import type { ExecEvent } from "@flowwright/core";
import type { ProjectRow, RunStore } from "@flowwright/runtime";
import { createWorkerPool, type WorkerPool, type WorkerPoolOptions } from "./worker.js";
import type { RunProjectOptions } from "./projects.js";

/** Events streamed to per-run subscribers (a superset of {@link ExecEvent}). */
export type QueueEvent =
  | ExecEvent
  | { type: "phase"; line: string }
  | { type: "run.result"; runId: string; status: string; exitCode: number }
  | { type: "error"; runId: string; error: string; violations?: unknown };

export interface QueueOptions {
  store: RunStore;
  logsRoot: string;
  /** In-process worker loops. Default 2. Use 0 to delegate to external workers. */
  concurrency?: number;
  env?: Record<string, string>;
  policy?: RunProjectOptions["policy"];
  executor?: RunProjectOptions["executor"];
  /** Key to decrypt stored credentials bound to runs. */
  secretKey?: Buffer;
  /** Where artifact bytes go. Default: filesystem under `logsRoot`. */
  artifactStore?: RunProjectOptions["artifactStore"];
  /** Where per-stage logs are uploaded. Default: local filesystem. */
  logStore?: RunProjectOptions["logStore"];
  /** Shared build cache. Default: filesystem cache. */
  cacheStore?: RunProjectOptions["cacheStore"];
  /** Mints checkout credentials for provider-triggered runs in the pool. */
  mintCheckout?: WorkerPoolOptions["mintCheckout"];
  /** Ephemeral Git proxy env builder for clone/fetch. */
  gitProxyEnv?: WorkerPoolOptions["gitProxyEnv"];
  /** Worker-inventory labels/version advertised by the in-process pool. */
  labels?: string[];
  version?: string;
  /** Run-id generator (injectable for tests). */
  genId?: () => string;
  /** Wall clock (injectable for tests). */
  now?: () => number;
  /** Lease + idle-poll tuning passed to the worker pool. */
  leaseMs?: number;
  pollMs?: number;
  /** Optional log sink for queue lifecycle notices. */
  log?: (line: string) => void;
}

export interface RunQueue {
  /** Persist a `queued` run and wake workers; returns the new run id. `triggeredBy`
   * attributes the run (user name, `webhook:github`, `schedule`, …). */
  enqueue(project: ProjectRow, triggeredBy?: string, opts?: { priority?: number; kind?: string; gitBranch?: string; source?: { provider: string; configId?: string; repositoryId: string; eventType: string; ref: string; sha?: string; headRef?: string; changeNumber?: number; deliveryId: string } }): Promise<string>;
  /** Stream a run's queue/exec/result events (only when claimed in-process). */
  subscribe(runId: string, listener: (event: QueueEvent) => void): () => void;
  /** Requeue runs whose worker lease lapsed; returns count. */
  recover(): Promise<number>;
  stats(): Promise<{ queued: number; running: number; concurrency: number }>;
  /** Resize the in-process worker pool at runtime (0 = enqueue-only). */
  setConcurrency(n: number): void;
  /** Resolves when this process is idle and the shared queue is empty. */
  onIdle(): Promise<void>;
  /** Begin claiming (in-process pool). */
  start(): void;
  /** Stop claiming, cancel active runs, and wait for worker loops to exit. */
  stop(): Promise<void>;
}

export function createRunQueue(opts: QueueOptions): RunQueue {
  const concurrency = Math.max(0, opts.concurrency ?? 2);
  const now = opts.now ?? (() => Date.now());
  const genId = opts.genId ?? (() => newId("run", 5));

  const subscribers = new Map<string, Set<(e: QueueEvent) => void>>();

  function fanout(runId: string, event: QueueEvent): void {
    const set = subscribers.get(runId);
    if (set) for (const fn of set) fn(event);
    if (event.type === "run.result" || event.type === "error") subscribers.delete(runId);
  }

  const pool: WorkerPool = createWorkerPool({
    store: opts.store,
    logsRoot: opts.logsRoot,
    concurrency,
    env: opts.env ?? {},
    ...(opts.policy ? { policy: opts.policy } : {}),
    ...(opts.executor ? { executor: opts.executor } : {}),
    ...(opts.secretKey !== undefined ? { secretKey: opts.secretKey } : {}),
    ...(opts.artifactStore !== undefined ? { artifactStore: opts.artifactStore } : {}),
    ...(opts.logStore !== undefined ? { logStore: opts.logStore } : {}),
    ...(opts.cacheStore !== undefined ? { cacheStore: opts.cacheStore } : {}),
    ...(opts.mintCheckout !== undefined ? { mintCheckout: opts.mintCheckout } : {}),
    ...(opts.gitProxyEnv !== undefined ? { gitProxyEnv: opts.gitProxyEnv } : {}),
    ...(opts.labels !== undefined ? { labels: opts.labels } : {}),
    ...(opts.version !== undefined ? { version: opts.version } : {}),
    ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}),
    ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
    now,
    ...(opts.log ? { log: opts.log } : {}),
    emit: fanout,
  });

  let started = false;
  let startPromise: Promise<unknown> | undefined;
  function ensureStarted(): void {
    if (!started) {
      started = true;
      // async start (protocol preflight + initial expired-lease reap + registration).
      // Retained so onIdle/stats can await the initial reap before judging idleness.
      startPromise = pool.start();
    }
  }
  // Eagerly start so enqueued work drains even if the caller forgets to start.
  ensureStarted();

  return {
    async enqueue(project, triggeredBy, opts2) {
      const runId = genId();
      await opts.store.enqueueRun({
        id: runId,
        pipeline: project.name,
        projectId: project.id,
        queuedAt: now(),
        ...(triggeredBy !== undefined ? { triggeredBy } : {}),
        // Priority: a per-trigger override, else the project's default.
        priority: opts2?.priority ?? project.priority,
        // Run kind: "validation" = a dry-run; survives to the worker via the run row.
        ...(opts2?.kind !== undefined ? { kind: opts2.kind } : {}),
        // Manual "run against branch": the chosen branch becomes the run's git_branch and
        // is what the worker clones (no SCM source/SHA).
        ...(opts2?.gitBranch !== undefined ? { gitBranch: opts2.gitBranch } : {}),
        // Snapshot the project's routing onto the run; later
        // project edits do not change already-queued runs.
        ...(project.requiredLabels.length > 0 || project.requiredCapabilities.length > 0 || project.preferredLabels.length > 0
          ? { routing: { requiredLabels: project.requiredLabels, requiredCapabilities: project.requiredCapabilities, preferredLabels: project.preferredLabels } }
          : {}),
        // Source-control context, incl. the event SHA the worker checks out.
        ...(opts2?.source !== undefined ? { source: opts2.source } : {}),
      });
      pool.wake();
      return runId;
    },
    subscribe(runId, listener) {
      let set = subscribers.get(runId);
      if (!set) {
        set = new Set();
        subscribers.set(runId, set);
      }
      set.add(listener);
      return () => {
        const s = subscribers.get(runId);
        if (s) {
          s.delete(listener);
          if (s.size === 0) subscribers.delete(runId);
        }
      };
    },
    recover() {
      return opts.store.reapExpiredRuns(now());
    },
    setConcurrency(n) {
      pool.setConcurrency(n);
    },
    async stats() {
      let queued = 0;
      try {
        queued = await opts.store.countQueued();
      } catch {
        /* store closed */
      }
      return { queued, running: pool.active(), concurrency: pool.concurrency() };
    },
    async onIdle() {
      // Wait for the async start (incl. the initial expired-lease reap) so a
      // just-requeued run is reflected before we judge the pool idle.
      if (startPromise) await startPromise;
      return pool.onIdle();
    },
    start: ensureStarted,
    stop() {
      return pool.stop();
    },
  };
}
