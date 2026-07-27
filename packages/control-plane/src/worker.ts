/**
 * Worker pool over the **shared** run queue (the `runs` table). N claim-loops
 * each atomically claim the oldest `queued` project run, lease it, execute it,
 * and heartbeat the lease until done — so the same pool logic runs inside the
 * server process *and* in standalone `flow worker` processes against one store.
 *
 * Crash safety: a claimed run carries a `leased_until`; a reaper requeues runs
 * whose lease lapsed (a worker died mid-run) so another worker retries them.
 *
 * Distribution caveat: live per-run event streaming (SSE) only reaches a caller
 * when the run is claimed by the *same* process. Runs executed by a remote
 * worker still record to the shared store; the dashboard reflects them by poll.
 */
import { randomBytes } from "node:crypto";
import { arch, hostname, platform } from "node:os";
import type { ExecEvent } from "@flowwright/core";
import type { RunRow, RunStore } from "@flowwright/runtime";
import { WORKER_PROTOCOL_VERSION, isWorkerProtocolCompatible } from "@flowwright/api-contract";
import { hashToken } from "./auth.js";
import { PolicyError, runProject, type RunProjectOptions } from "./projects.js";
import type { QueueEvent } from "./queue.js";

/**
 * Mints a short-lived, read-only git checkout credential for a provider-triggered
 * run. The control plane owns the provider App key / OAuth secret, so this is the
 * seam that keeps them off workers: the embedded server pool mints in-process,
 * while a standalone worker fetches over HTTP. Returns `null` when no credential is
 * available (⇒ the run falls back to a tokenless branch-tip clone).
 */
export type CheckoutMinter = (run: RunRow) => Promise<{ token: string; username?: string } | null>;

/**
 * Capabilities a worker can self-detect: its OS and CPU architecture.
 * `docker`/`gpu`/etc are operator-configured (they need probing or are policy),
 * so they are merged in from `WorkerPoolOptions.capabilities`.
 */
export function detectCapabilities(): string[] {
  const os = platform() === "win32" ? "windows" : platform() === "darwin" ? "darwin" : "linux";
  const cpu = arch() === "arm64" ? "arm64" : "x64";
  return [os, cpu];
}

export interface WorkerPoolOptions {
  store: RunStore;
  logsRoot: string;
  /** Concurrent claim-loops in this process. 0 = enqueue-only (no execution here). */
  concurrency: number;
  env?: Record<string, string>;
  policy?: RunProjectOptions["policy"];
  executor?: RunProjectOptions["executor"];
  /** Lease duration; a crashed worker's run is requeued after it lapses. Default 60s. */
  leaseMs?: number;
  /** Idle poll interval when the queue is empty. Default 250ms. */
  pollMs?: number;
  /** How often a running worker renews its lease and checks for cancellation. Default 1s. */
  cancelPollMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Per-run event sink (for SSE fan-out when this process runs the job). */
  emit?: (runId: string, event: QueueEvent) => void;
  /** Stable id for this pool/process (for lease ownership). */
  workerId?: string;
  /** Key to decrypt stored credentials bound to runs. */
  secretKey?: Buffer;
  /** Where collected artifact bytes go. Default: filesystem under `logsRoot`. */
  artifactStore?: RunProjectOptions["artifactStore"];
  /** Where per-stage logs are uploaded. Default: local filesystem. */
  logStore?: RunProjectOptions["logStore"];
  /** Shared build cache. Default: filesystem cache. */
  cacheStore?: RunProjectOptions["cacheStore"];
  /** Credential providers. Defaults to builtin/env/file. */
  credentialProviders?: RunProjectOptions["credentialProviders"];
  /** Ephemeral Git proxy env builder for clone/fetch. */
  gitProxyEnv?: RunProjectOptions["gitProxyEnv"];
  /** Mints the short-lived checkout credential for a provider-triggered run just
   * before clone. When absent, provider runs clone the branch tip tokenless. */
  mintCheckout?: CheckoutMinter;
  /** Free-form labels advertised in the worker inventory (e.g. `["linux","gpu"]`). */
  labels?: string[];
  /** Capabilities advertised. Defaults to auto-detected platform/arch. */
  capabilities?: string[];
  /** Server-owned worker identity. When present, the pool presents the
   * enrollment token at registration; on success the worker is marked `trusted`
   * and stamped with the identity's server-assigned labels. Without it (or on a
   * bad token) the worker is untrusted — its self-asserted {@link labels} can
   * route ordinary work but never satisfy a privileged (production/credential) gate. */
  identity?: { name: string; token: string };
  /** Version string advertised in the inventory. */
  version?: string;
  /** Inventory registration heartbeat interval. Default 5s. */
  heartbeatMs?: number;
  /** Outbound-proxy mode + active revision this worker booted with,
   * reported in the inventory so the fleet view can spot stale workers. */
  proxyMode?: "inherit" | "disabled" | "custom";
  proxyRevision?: number | null;
}

export interface WorkerPool {
  /** Begin claiming. Returns false if it refused (incompatible protocol,). */
  start(): Promise<boolean>;
  /** Resize the pool (claim-loops) at runtime; 0 = enqueue-only. */
  setConcurrency(n: number): void;
  /** Current target concurrency. */
  concurrency(): number;
  /** Stop claiming, cancel active runs, and resolve once every claim-loop exits. */
  stop(): Promise<void>;
  /** Nudge idle loops to claim now (after an enqueue). */
  wake(): void;
  /** Runs currently executing in this process. */
  active(): number;
  /** Resolves when this process is idle and the shared queue is empty. */
  onIdle(): Promise<void>;
  workerId: string;
}

export function createWorkerPool(opts: WorkerPoolOptions): WorkerPool {
  const leaseMs = opts.leaseMs ?? 60_000;
  const pollMs = opts.pollMs ?? 250;
  const cancelPollMs = opts.cancelPollMs ?? 1000;
  const now = opts.now ?? (() => Date.now());
  const workerId = opts.workerId ?? `${hostname()}-${process.pid}-${randomBytes(3).toString("hex")}`;
  const emit = opts.emit ?? (() => {});
  const heartbeatMs = opts.heartbeatMs ?? 5_000;
  const labels = opts.labels ?? [];
  // Auto-detected platform/arch, merged with any operator-configured extras.
  const capabilities = [...new Set([...detectCapabilities(), ...(opts.capabilities ?? [])])];
  const version = opts.version ?? "0.0.0";
  // Resolve trust against the server-owned identity at each registration
  // (so a revoked/relabeled identity is re-evaluated on start and on resize).
  // `trustedLabels` are authoritative for privileged gates; `labels` are hints.
  let trusted = false;
  let trustedLabels: string[] = [];
  let identityName: string | null = null;
  /** Effective labels for *ordinary* routing: self-asserted ∪ server-trusted. */
  function routingLabels(): string[] {
    return [...new Set([...labels, ...trustedLabels])];
  }

  let running = false;
  let active = 0;
  let draining = false;
  // Editable in-process concurrency: `target` claim-loops should run;
  // `live` is how many currently do. A loop exits when live > target (shrink);
  // setConcurrency spawns more on grow. The check+decrement is synchronous, so
  // single-threaded JS lets exactly the surplus loops bow out — no overshoot.
  let target = Math.max(0, opts.concurrency);
  let live = 0;
  let startedAt = 0;
  let inventoryTimer: ReturnType<typeof setInterval> | undefined;
  const wakers = new Set<() => void>();
  const idleWaiters: Array<() => void> = [];
  const activeRuns = new Map<string, AbortController>();
  const loops = new Set<Promise<void>>();
  let reaper: ReturnType<typeof setInterval> | undefined;
  let stopPromise: Promise<void> | undefined;

  function wake(): void {
    const fns = [...wakers];
    wakers.clear();
    for (const f of fns) f();
  }

  function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(t);
        wakers.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      if (typeof t === "object" && t !== null && "unref" in t) (t as { unref: () => void }).unref();
      wakers.add(done);
    });
  }

  async function settleIdle(): Promise<void> {
    if (active === 0 && (await safeCountQueued()) === 0) {
      const fns = idleWaiters.splice(0);
      for (const f of fns) f();
    }
  }

  async function safeCountQueued(): Promise<number> {
    try {
      return await opts.store.countQueued();
    } catch {
      return 0;
    }
  }

  function spawnLoop(): void {
    live++;
    const task = loop().finally(() => loops.delete(task));
    loops.add(task);
  }

  /** Spawn claim-loops up to `target` (grow). Shrink is handled inside loop. */
  function fill(): void {
    while (running && live < target) spawnLoop();
  }

  /** Register/refresh (or deregister) this pool in the worker inventory to match
   * `target`. Idempotent — called on start and on every resize. */
  async function refreshInventory(): Promise<void> {
    try {
      if (target > 0) {
        // Re-resolve trust against the live identity table: a known, non-revoked
        // token grants the server-assigned labels; anything else fails closed.
        if (opts.identity !== undefined) {
          const verified = await opts.store.verifyWorkerIdentity(opts.identity.name, hashToken(opts.identity.token), now());
          trusted = verified !== null;
          trustedLabels = verified?.trustedLabels ?? [];
          identityName = trusted ? opts.identity.name : null;
        }
        await opts.store.registerWorker({ id: workerId, host: hostname(), pid: process.pid, concurrency: target, labels, capabilities, version, protocol: WORKER_PROTOCOL_VERSION, startedAt, lastSeen: now(), identity: identityName, trusted, trustedLabels, ...(opts.proxyMode !== undefined ? { proxyMode: opts.proxyMode } : {}), ...(opts.proxyRevision !== undefined ? { proxyRevision: opts.proxyRevision } : {}) });
        if (inventoryTimer === undefined) {
          inventoryTimer = setInterval(() => {
            void (async () => {
              try {
                await opts.store.heartbeatWorker(workerId, { active, lastSeen: now() });
                const want = await opts.store.getWorkerDraining(workerId);
                if (want && !draining) wake();
                draining = want;
              } catch {
                /* ignore */
              }
            })();
          }, heartbeatMs);
          if (inventoryTimer && "unref" in inventoryTimer) (inventoryTimer as unknown as { unref: () => void }).unref();
        }
      } else {
        if (inventoryTimer !== undefined) {
          clearInterval(inventoryTimer);
          inventoryTimer = undefined;
        }
        try {
          await opts.store.removeWorker(workerId);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  async function loop(): Promise<void> {
    while (running) {
      if (live > target) {
        live--; // pool shrank → this loop bows out (sync check+decrement: no overshoot)
        return;
      }
      // While draining, stop claiming new runs (in-flight ones finish).
      let claimed: RunRow | null = null;
      if (!draining) {
        try {
          claimed = await opts.store.claimNextRun({ workerId, labels: routingLabels(), capabilities, leaseMs, now: now() });
        } catch {
          claimed = null;
        }
      }
      if (claimed === null) {
        await settleIdle();
        await sleep(pollMs);
        continue;
      }
      const controller = new AbortController();
      activeRuns.set(claimed.id, controller);
      active++;
      try {
        await execute(claimed, controller);
      } finally {
        activeRuns.delete(claimed.id);
        active--;
        await settleIdle();
      }
    }
  }

  async function execute(run: RunRow, controller: AbortController): Promise<void> {
    const runId = run.id;
    const signal = controller.signal;
    const project = run.projectId === null ? null : await opts.store.getProject(run.projectId);
    if (project === null) {
      await finishFailed(runId);
      emit(runId, { type: "error", runId, error: "project no longer exists" });
      return;
    }
    opts.log?.(`▶ run ${runId} (${project.name}) on ${workerId}`);
    emit(runId, { type: "phase", line: "running" });

    // a provider-triggered run checks out the immutable event SHA using a fresh
    // short-lived read-only token. The token is minted through `mintCheckout` (the
    // control plane holds the App key); the clone URL is non-secret store data.
    let checkout: RunProjectOptions["checkout"];
    if (run.source !== null && opts.mintCheckout !== undefined) {
      try {
        const cred = await opts.mintCheckout(run);
        if (cred !== null) {
          const link = await opts.store.getProjectRepositoryLink(project.id);
          const repo = link !== null ? await opts.store.getProviderRepository(link.installationId, link.providerRepositoryId) : null;
          checkout = { token: cred.token, ...(cred.username !== undefined ? { username: cred.username } : {}), ...(run.gitSha !== null ? { sha: run.gitSha } : {}), ...(repo?.cloneUrl !== undefined ? { cloneUrl: repo.cloneUrl } : {}) };
        }
      } catch (e) {
        emit(runId, { type: "phase", line: `checkout credential unavailable: ${e instanceof Error ? e.message : String(e)}` });
      }
    }

    // One ticker renews the lease and watches for a cancellation request — a
    // requested cancel aborts the run's signal (observed cross-process via the
    // shared store, since the canceller may be a different process).
    const hb = setInterval(() => {
      void (async () => {
        try {
          await opts.store.heartbeatRun(runId, workerId, now() + leaseMs);
          if (!signal.aborted && (await opts.store.isCancelRequested(runId))) controller.abort();
        } catch {
          /* store unavailable; reaper will requeue if we truly died */
        }
      })();
    }, Math.max(50, Math.min(cancelPollMs, Math.floor(leaseMs / 3))));
    if ("unref" in hb) (hb as unknown as { unref: () => void }).unref();

    try {
      const result = await runProject(project, {
        store: opts.store,
        logsRoot: opts.logsRoot,
        genId: () => runId,
        env: opts.env ?? {},
        workerId,
        ...(opts.secretKey !== undefined ? { secretKey: opts.secretKey } : {}),
        ...(opts.artifactStore !== undefined ? { artifactStore: opts.artifactStore } : {}),
        ...(opts.logStore !== undefined ? { logStore: opts.logStore } : {}),
        ...(opts.cacheStore !== undefined ? { cacheStore: opts.cacheStore } : {}),
        ...(opts.credentialProviders !== undefined ? { credentialProviders: opts.credentialProviders } : {}),
        ...(opts.gitProxyEnv !== undefined ? { gitProxyEnv: opts.gitProxyEnv } : {}),
        ...(checkout !== undefined ? { checkout } : {}),
        // Manual "run against branch": no SCM source, so the queued branch drives the checkout.
        ...(run.source === null && run.gitBranch !== null ? { branch: run.gitBranch } : {}),
        // A "validation" run is a dry-run: clone→setup→load→validate→policy, then
        // stop before executing any stage.
        ...(run.kind === "validation" ? { dryRun: true } : {}),
        // privileged gates (credentials, production routing) see the
        // server-trusted labels only — never the self-asserted ones.
        workerLabels: trustedLabels,
        workerTrusted: trusted,
        ...(run.triggeredBy !== null ? { triggeredBy: run.triggeredBy } : {}),
        ...(opts.policy ? { policy: opts.policy } : {}),
        ...(opts.executor ? { executor: opts.executor } : {}),
        signal,
        emit: (e: ExecEvent) => emit(runId, e),
        log: (line) => emit(runId, { type: "phase", line }),
      });
      emit(runId, { type: "run.result", runId, status: result.status, exitCode: result.exitCode });
    } catch (e) {
      if (signal.aborted) {
        // Durable terminal marker so the event log (and any reconnecting client)
        // reflects the cancellation; runProject threw before emitting run.finished.
        try {
          await opts.store.appendRunEvent({ runId, type: "run.finished", emittedAt: now(), workerId, payload: { type: "run.finished", status: "cancelled", exitCode: 130, durationMs: 0, at: now() } satisfies ExecEvent });
        } catch {
          /* best-effort */
        }
        await finishCancelled(runId);
        emit(runId, { type: "run.result", runId, status: "cancelled", exitCode: 130 });
      } else {
        // A pre-stage failure (clone/setup/load/policy) throws before runPlan
        // emits any event — record a durable run.error so the live console and
        // reconnecting clients can show *why* it failed, not just "failed".
        const message = e instanceof PolicyError ? "policy violation" : e instanceof Error ? e.message : String(e);
        try {
          await opts.store.appendRunEvent({
            runId,
            type: "run.error",
            emittedAt: now(),
            workerId,
            payload: { type: "run.error", message, ...(e instanceof PolicyError ? { violations: e.violations } : {}) },
          });
        } catch {
          /* best-effort */
        }
        await finishFailed(runId);
        if (e instanceof PolicyError) emit(runId, { type: "error", runId, error: "policy violation", violations: e.violations });
        else emit(runId, { type: "error", runId, error: message });
      }
    } finally {
      clearInterval(hb);
    }
  }

  async function finishFailed(runId: string): Promise<void> {
    try {
      await opts.store.finishRun(runId, { status: "failed", exitCode: 1, finishedAt: now(), durationMs: 0 });
    } catch {
      /* store closed during shutdown */
    }
  }

  async function finishCancelled(runId: string): Promise<void> {
    try {
      await opts.store.finishRun(runId, { status: "cancelled", exitCode: 130, finishedAt: now(), durationMs: 0 });
    } catch {
      /* store unavailable during forced shutdown */
    }
  }

  return {
    workerId,
    async start() {
      if (running) return true;
      // Protocol preflight: if the control plane stamped a protocol version
      // this worker can't speak, refuse to claim runs rather than risk
      // mis-handling the shared run/event protocol.
      try {
        const stamped = await opts.store.getMeta("server_protocol");
        if (stamped !== null && !isWorkerProtocolCompatible(Number(stamped))) {
          opts.log?.(`✗ incompatible worker protocol: this worker speaks v${WORKER_PROTOCOL_VERSION}, server speaks v${stamped} — not claiming runs`);
          return false;
        }
      } catch {
        /* no meta / store issue — proceed (single-node bootstrap before any stamp) */
      }
      running = true;
      startedAt = now();
      try {
        const reaped = await opts.store.reapExpiredRuns(now());
        if (reaped > 0) opts.log?.(`requeued ${reaped} stale run(s)`);
      } catch {
        /* ignore */
      }
      reaper = setInterval(() => {
        void (async () => {
          try {
            if ((await opts.store.reapExpiredRuns(now())) > 0) wake();
          } catch {
            /* ignore */
          }
        })();
      }, leaseMs);
      if (reaper && "unref" in reaper) (reaper as unknown as { unref: () => void }).unref();

      // Register in the inventory (executing pools only) + heartbeat, then spawn
      // `target` claim-loops. Both adapt when setConcurrency resizes the pool.
      await refreshInventory();
      fill();
      return true;
    },

    /** Resize the in-process pool at runtime (the editable concurrency setting). */
    setConcurrency(n) {
      target = Math.max(0, Math.floor(n));
      if (running) {
        void refreshInventory(); // best-effort re-register (own try/catch); never throws
        fill(); // grow: spawn missing loops
        wake(); // shrink: nudge surplus loops to re-check and exit
      }
    },
    concurrency() {
      return target;
    },
    stop() {
      if (stopPromise !== undefined) return stopPromise;
      stopPromise = (async () => {
        running = false;
        if (reaper) clearInterval(reaper);
        reaper = undefined;
        if (inventoryTimer) clearInterval(inventoryTimer);
        inventoryTimer = undefined;
        for (const controller of activeRuns.values()) controller.abort();
        wake();
        await Promise.all([...loops]);
        try {
          await opts.store.removeWorker(workerId);
        } catch {
          /* store may be closing during shutdown */
        }
      })();
      return stopPromise;
    },
    wake,
    active() {
      return active;
    },
    async onIdle() {
      if (active === 0 && (await safeCountQueued()) === 0) return;
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
  };
}
