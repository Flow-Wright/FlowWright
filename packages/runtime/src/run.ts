/**
 * Run a validated execution plan: topological order by `needs`, evaluate `when`,
 * execute stages fail-fast (honoring `continueOnError`/`retries`/timeouts), and
 * emit the typed event stream. Runs up to N stages concurrently over the DAG —
 * N from `options.concurrency` (e.g. the CLI `-j` flag), else the plan's declared
 * `concurrency`, else 1 (sequential). This is intra-run parallelism; queue-level
 * concurrency across runs is handled outside this local plan runner.
 */
import type {
  ExecEvent,
  ExecutionPlan,
  IRStage,
  IRStep,
  RunStatus,
  StageStatus,
  WhenDescriptor,
} from "@flowwright/core";
import { join, posix, resolve } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { LocalShellExecutor, type StageResources, type StageSetup, type StepExecutor, type StepRunContext, type WorkspaceMount } from "./executor.js";
import { FileCacheStore, type CacheStore } from "./cache.js";
import { FileStashStore, type StashStore } from "./stash.js";
import { parseDuration } from "./duration.js";

export interface GitInfo {
  readonly branch?: string;
  readonly sha?: string;
  readonly tag?: string;
}

/**
 * An incremental redactor. Unlike a fixed `(text) => string` function, values
 * can be registered as they are resolved (per stage, just-in-time), so a
 * credential resolved immediately before a stage is masked in that stage's very
 * first output chunk.
 */
export interface Redactor {
  redact(text: string): string;
  register(values: readonly string[]): void;
}

/** A credential value the runtime must write to a temp file before the stage runs. */
export interface ResolvedCredentialFile {
  /** Env var to set to the created temp file's path. */
  readonly pathVar: string;
  /** File contents (sensitive — registered with the redactor). */
  readonly contents: string;
  /** File mode; defaults to 0o600 (owner read/write only). */
  readonly mode?: number;
}

/** Env to add to a stage, files to materialize, and values to register with the redactor. */
export interface ResolvedStageCredentials {
  /** Direct env bindings (secretText value, username/password). Forwarded into containers. */
  readonly env: Record<string, string>;
  /** File bindings (secretFile/sshPrivateKey) the runtime writes to temp files, mode 0600. */
  readonly files?: readonly ResolvedCredentialFile[];
  /** All resolved secret values — registered with the redactor before any output. */
  readonly values: readonly string[];
}

/**
 * Resolves a stage's declared credentials just-in-time. Rejects (fail-closed) on
 * a missing/unauthorized/undecryptable credential, which fails the stage. The
 * caller owns any `credential.use`/`credential.resolve_failed` audit.
 */
export type StageCredentialResolver = (
  stage: IRStage,
  ctx: { readonly signal: AbortSignal },
) => Promise<ResolvedStageCredentials>;

export interface RunPlanOptions {
  /** Step executor; defaults to {@link LocalShellExecutor}. */
  readonly executor?: StepExecutor;
  /** Event sink (the bus). Defaults to a no-op. */
  readonly emit?: (event: ExecEvent) => void;
  /** Abort to cancel the run. */
  readonly signal?: AbortSignal;
  /** Project root. Default `"."`. */
  readonly cwd?: string;
  /** Base environment (callers typically pass `process.env`). Default `{}`. */
  readonly env?: Record<string, string>;
  /** Git context for evaluating declarative `when`. */
  readonly git?: GitInfo;
  /** Clock, injectable for tests. Default `Date.now`. */
  readonly now?: () => number;
  /**
   * Redactor applied to every output chunk before it is emitted. Either a plain
   * function (back-compat) or an incremental {@link Redactor} so stage-resolved
   * credential values can be registered just-in-time.
   */
  readonly redact?: ((text: string) => string) | Redactor;
  /** Resolves a stage's declared credentials just-in-time, scoped to that stage. */
  readonly resolveStageCredentials?: StageCredentialResolver;
  /** Cache store; defaults to a {@link FileCacheStore} under `<cwd>/.flowwright/cache`. */
  readonly cache?: CacheStore;
  /** Stash store; defaults to a per-run {@link FileStashStore} cleared when the run ends. */
  readonly stash?: StashStore;
  /** Max stages to run at once over the `needs` DAG. Default 1 (sequential). */
  readonly concurrency?: number;
  /** How container steps mount the workspace (from the executor's `prepareWorkspace`
   * hook). Default bind; a remote executor sets a named volume. */
  readonly workspaceMount?: WorkspaceMount;
  /** Per-run isolated `docker --config` dir (per-run registry login). */
  readonly dockerConfigDir?: string;
}

export interface RunResult {
  readonly status: RunStatus;
  readonly exitCode: number;
}

interface StageDeps {
  readonly executor: StepExecutor;
  readonly emit: (event: ExecEvent) => void;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly now: () => number;
  readonly redactor: Redactor;
  readonly resolveCredentials?: StageCredentialResolver;
  /** Pure env-binding credential values to forward into a container (not the host env). */
  readonly credentialEnv?: Record<string, string>;
  /** File-binding credentials to bind-mount into a container (host path → in-container path + env var). */
  readonly credentialFiles?: ReadonlyArray<{ hostPath: string; containerPath: string; env: string }>;
  /** Workspace mount for container steps (bind or a remote named volume). */
  readonly workspaceMount?: WorkspaceMount;
  /** Per-run isolated `docker --config` dir. */
  readonly dockerConfigDir?: string;
  /** Stage-scoped network for container steps (set when the stage has services). */
  readonly network?: string;
  readonly cache: CacheStore;
  readonly stash: StashStore;
}

/** Normalize the back-compat `redact` option into a {@link Redactor}. */
function normalizeRedactor(redact: RunPlanOptions["redact"]): Redactor {
  if (redact === undefined) return { redact: (t) => t, register: () => {} };
  if (typeof redact === "function") return { redact, register: () => {} };
  return redact;
}

const CANCELLED_EXIT = 130;
// Caps abort-cleanup so a hung `post.always` can't wedge shutdown; promote to a RunPlanOption if a real pipeline needs longer.
const ABORT_CLEANUP_MS = 30_000;

export async function runPlan(plan: ExecutionPlan, options: RunPlanOptions = {}): Promise<RunResult> {
  const cwd = options.cwd ?? ".";
  const deps: StageDeps = {
    executor: options.executor ?? new LocalShellExecutor(),
    emit: options.emit ?? (() => {}),
    cwd,
    env: options.env ?? {},
    now: options.now ?? Date.now,
    redactor: normalizeRedactor(options.redact),
    ...(options.resolveStageCredentials !== undefined ? { resolveCredentials: options.resolveStageCredentials } : {}),
    ...(options.workspaceMount !== undefined ? { workspaceMount: options.workspaceMount } : {}),
    ...(options.dockerConfigDir !== undefined ? { dockerConfigDir: options.dockerConfigDir } : {}),
    cache: options.cache ?? new FileCacheStore(resolve(cwd, ".flowwright", "cache")),
    stash: options.stash ?? new FileStashStore(resolve(cwd, ".flowwright", "stash", randomBytes(6).toString("hex"))),
  };
  const signal = options.signal ?? new AbortController().signal;
  const git = options.git ?? {};

  // An executor option (CLI `-j`) overrides the plan's declared concurrency; absent both, 1.
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? plan.concurrency ?? 1));
  const order = topoSort(plan.stages);
  const runStart = deps.now();
  deps.emit({ type: "run.started", plan, at: runStart });

  try {
  const status = new Map<string, StageStatus>();
  // Stages that hard-failed (or were skipped because an upstream did). Their
  // dependents skip. A `continueOnError` failure does NOT block dependents.
  const blocked = new Set<string>();
  const remaining = new Set(order.map((s) => s.id));
  const inFlight = new Map<string, Promise<void>>();
  let runFailed = false;
  let failExit = 1;
  let cancelled = false;

  // Decide whether a ready stage should be skipped (cancel/upstream/when).
  // Returns true if it was skipped, false if it should run.
  const decideSkip = (stage: IRStage): boolean => {
    if (cancelled || signal.aborted) {
      cancelled = true;
      status.set(stage.id, "skipped");
      deps.emit({ type: "stage.skipped", stageId: stage.id, reason: "cancelled", at: deps.now() });
      return true;
    }
    if (runFailed || stage.needs.some((n) => blocked.has(n))) {
      status.set(stage.id, "skipped");
      blocked.add(stage.id);
      deps.emit({ type: "stage.skipped", stageId: stage.id, reason: "upstream-failed", at: deps.now() });
      return true;
    }
    if (!shouldRun(stage.when, git)) {
      status.set(stage.id, "skipped");
      deps.emit({ type: "stage.skipped", stageId: stage.id, reason: "when", at: deps.now() });
      return true;
    }
    return false;
  };

  const startStage = (stage: IRStage): void => {
    const p = runStage(stage, signal, deps).then((outcome) => {
      status.set(stage.id, outcome.status);
      if (outcome.status === "cancelled") cancelled = true;
      else if (outcome.status === "failed" && !stage.continueOnError) {
        runFailed = true;
        failExit = outcome.exitCode ?? 1;
        blocked.add(stage.id);
      }
      inFlight.delete(stage.id);
    });
    inFlight.set(stage.id, p);
  };

  // Schedule stages over the DAG: a stage starts once all its needs are decided
  // and a slot is free; runs up to `concurrency` at once.
  while (remaining.size > 0 || inFlight.size > 0) {
    for (const stage of order) {
      if (inFlight.size >= concurrency) break;
      if (!remaining.has(stage.id)) continue;
      if (!stage.needs.every((n) => status.has(n))) continue; // deps not all decided
      remaining.delete(stage.id);
      if (!decideSkip(stage)) startStage(stage);
    }
    if (inFlight.size === 0) {
      // Nothing running and nothing startable: skip any stragglers (defensive — a
      // valid DAG only reaches here when remaining is empty).
      for (const id of [...remaining]) {
        remaining.delete(id);
        status.set(id, "skipped");
        deps.emit({ type: "stage.skipped", stageId: id, reason: "upstream-failed", at: deps.now() });
      }
      break;
    }
    await Promise.race([...inFlight.values()]);
  }

  // Post lifecycle: runs after the DAG completes, based on the final status. Out
  // of the needs graph — reuses runStage for retries/timeout/events. A post
  // handler that fails flips an otherwise-successful run to failed; it never
  // overrides an existing failure. On cancel, only `always` runs (cleanup, not
  // the outcome handlers): the run signal is already
  // aborted, so it gets a fresh, bounded signal and its outcome never changes the
  // cancelled status.
  let finalFailed = runFailed;
  let finalExit = failExit;
  if (plan.post !== undefined) {
    if (cancelled) {
      if (plan.post.always !== undefined) await runStage(plan.post.always, AbortSignal.timeout(ABORT_CLEANUP_MS), deps);
    } else {
      const flip = (o: StageOutcome): void => {
        if (o.status === "failed" && !finalFailed) {
          finalFailed = true;
          finalExit = o.exitCode ?? 1;
        }
      };
      // success/failure are decided by the DAG outcome; `always` runs last so
      // cleanup happens after the outcome-specific handler.
      if (!runFailed && plan.post.success !== undefined) flip(await runStage(plan.post.success, signal, deps));
      if (runFailed && plan.post.failure !== undefined) await runStage(plan.post.failure, signal, deps);
      if (plan.post.always !== undefined) flip(await runStage(plan.post.always, signal, deps));
    }
  }

  const runStatus: RunStatus = cancelled ? "cancelled" : finalFailed ? "failed" : "success";
  const exitCode = cancelled ? CANCELLED_EXIT : finalFailed ? finalExit : 0;
  deps.emit({ type: "run.finished", status: runStatus, exitCode, durationMs: deps.now() - runStart, at: deps.now() });
  return { status: runStatus, exitCode };
  } finally {
    // Stashes are ephemeral — delete this run's stash dir on any exit.
    await deps.stash.clear().catch(() => {});
  }
}

interface StageOutcome {
  readonly status: StageStatus;
  readonly exitCode: number | null;
}

async function runStage(stage: IRStage, parentSignal: AbortSignal, deps: StageDeps): Promise<StageOutcome> {
  const stageStart = deps.now();
  deps.emit({ type: "stage.started", stageId: stage.id, name: stage.name, at: stageStart });

  await applyCache(stage, "restore", deps);
  await applyStash(stage, "restore", deps);

  // Resolve declared credentials just-in-time and inject them into THIS stage's
  // environment only — a sibling stage never sees another's value. Register the
  // values with the redactor before any step output can be emitted. File/ssh
  // bindings are written to temp files (mode 0600) deleted in `finally`.
  let stageDeps = deps;
  let tmpDir: string | undefined;
  const failClosed = (): StageOutcome => {
    deps.emit({ type: "stage.finished", stageId: stage.id, status: "failed", durationMs: deps.now() - stageStart, attempts: 0, at: deps.now() });
    return { status: "failed", exitCode: 1 };
  };
  if (stage.credentials !== undefined && stage.credentials.length > 0 && deps.resolveCredentials !== undefined) {
    let resolved: ResolvedStageCredentials;
    try {
      resolved = await deps.resolveCredentials(stage, { signal: parentSignal });
    } catch {
      // The resolver owns the credential.resolve_failed audit; its error is
      // redacted upstream, so it is not echoed into the event stream.
      return failClosed();
    }
    deps.redactor.register(resolved.values);
    const files = resolved.files ?? [];
    const stageEnv = { ...deps.env, ...resolved.env };
    // For a container stage, file bindings are bind-mounted into the container at a
    // stable path and the env var repointed there (host paths are meaningless inside).
    let credentialFiles: Array<{ hostPath: string; containerPath: string; env: string }> | undefined;
    if (files.length > 0) {
      try {
        tmpDir = await mkdtemp(join(tmpdir(), "fw-cred-"));
        const mounts: Array<{ hostPath: string; containerPath: string; env: string }> = [];
        for (const f of files) {
          const safe = sanitizeFileName(f.pathVar);
          const dest = join(tmpDir, safe);
          await writeFile(dest, f.contents, { mode: f.mode ?? 0o600 });
          stageEnv[f.pathVar] = dest; // host path (used by local execution)
          mounts.push({ hostPath: dest, containerPath: posix.join("/run/flowwright-creds", safe), env: f.pathVar });
        }
        if (stage.container !== undefined) credentialFiles = mounts;
      } catch {
        if (tmpDir !== undefined) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        return failClosed();
      }
    }
    stageDeps = { ...deps, env: stageEnv, credentialEnv: resolved.env, ...(credentialFiles !== undefined ? { credentialFiles } : {}) };
  }

  // Services (sidecars): started once per stage on a stage-scoped network,
  // before the retry loop, torn down in `finally`. An executor without the
  // hook fails the stage closed — running "tests" without their database is a
  // worse failure than an explicit one.
  let stageResources: StageResources | undefined;
  const emitServiceLine = (line: string): void =>
    deps.emit({
      type: "step.output",
      stageId: stage.id,
      stepId: `${stage.id}:services`,
      stream: "stderr",
      chunk: `${line}\n`,
      at: deps.now(),
    });
  const hasServices = stage.services !== undefined && stage.services.length > 0;
  if (hasServices && deps.executor.prepareStage === undefined) {
    emitServiceLine(`stage declares services but the executor cannot run service containers (is Docker available?)`);
    if (tmpDir !== undefined) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    return failClosed();
  }
  // A pod-based executor (Kubernetes) also needs the hook for plain container
  // stages — call it whenever the stage needs a container runtime.
  if (deps.executor.prepareStage !== undefined && (hasServices || stage.container !== undefined)) {
    try {
      const setup: StageSetup = {
        ...(stageDeps.credentialEnv !== undefined ? { credentialEnv: stageDeps.credentialEnv } : {}),
        ...(stageDeps.credentialFiles !== undefined ? { credentialFiles: stageDeps.credentialFiles } : {}),
        ...(stageDeps.workspaceMount !== undefined ? { workspaceMount: stageDeps.workspaceMount } : {}),
        cwd: stageDeps.cwd,
      };
      stageResources = await deps.executor.prepareStage(stage, { log: emitServiceLine, signal: parentSignal }, setup);
    } catch (e) {
      emitServiceLine(`failed to prepare stage containers: ${(e as Error).message}`);
      if (tmpDir !== undefined) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      return failClosed();
    }
    if (stageResources.network !== undefined) stageDeps = { ...stageDeps, network: stageResources.network };
  }

  try {
    const stageTimeoutMs = stage.timeout !== null ? parseDuration(stage.timeout) : undefined;
    const maxAttempts = stage.retries + 1;
    let outcome: StageOutcome = { status: "failed", exitCode: 1 };

    let attempt = 0;
    for (; attempt < maxAttempts; attempt++) {
      const link = linkSignal(parentSignal, stageTimeoutMs);
      try {
        outcome = await runSteps(stage, link.signal, stageDeps);
        // A stage timeout surfaces as cancellation from the step; reclassify as failed.
        if (link.timedOut() && outcome.status === "cancelled") outcome = { status: "failed", exitCode: null };
      } finally {
        link.dispose();
      }
      if (outcome.status === "success" || outcome.status === "cancelled") break;
      // failed → retry while attempts remain
    }

    if (outcome.status === "success") {
      await applyCache(stage, "save", stageDeps);
      await applyStash(stage, "save", stageDeps);
    }

    deps.emit({
      type: "stage.finished",
      stageId: stage.id,
      status: outcome.status,
      durationMs: deps.now() - stageStart,
      attempts: attempt + (outcome.status === "failed" ? 0 : 1),
      at: deps.now(),
    });
    return outcome;
  } finally {
    // Best-effort service teardown — even on failure or cancel (fresh bounded
    // signal: the run's own signal may already be aborted).
    if (stageResources !== undefined && deps.executor.finalizeStage !== undefined) {
      await deps.executor
        .finalizeStage(stage, stageResources, { log: emitServiceLine, signal: AbortSignal.timeout(ABORT_CLEANUP_MS) })
        .catch(() => {});
    }
    // Always delete credential temp files — on success, failure, or cancel.
    if (tmpDir !== undefined) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Make a credential's env-var name safe to use as a temp file name. */
function sanitizeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, "_") || "cred";
}

/** Apply a stage's stash ops: `unstash` restores before its steps, `stash` saves after success. */
async function applyStash(stage: IRStage, op: "restore" | "save", deps: StageDeps): Promise<void> {
  for (const st of stage.stashes ?? []) {
    if (op === "restore" && st.op === "unstash") {
      const hit = await deps.stash.restore(st.name, deps.cwd).catch(() => false);
      deps.emit({ type: "stash.restored", stageId: stage.id, name: st.name, hit, at: deps.now() });
    } else if (op === "save" && st.op === "stash") {
      try {
        await deps.stash.save(st.name, deps.cwd, st.includes, st.excludes);
        deps.emit({ type: "stash.saved", stageId: stage.id, name: st.name, at: deps.now() });
      } catch {
        // Like cache, a stash write failure must never fail the run.
      }
    }
  }
}

/** Apply a stage's cache ops: restores before its steps, saves after success. */
async function applyCache(stage: IRStage, op: "restore" | "save", deps: StageDeps): Promise<void> {
  for (const ck of stage.cacheKeys) {
    if (ck.op !== op) continue;
    const key = ck.resolvedKey ?? ck.key;
    const dest = resolve(deps.cwd, ck.path);
    if (op === "restore") {
      const hit = await deps.cache.restore(key, dest).catch(() => false);
      deps.emit({ type: "cache.restored", stageId: stage.id, path: ck.path, key, hit, at: deps.now() });
    } else {
      try {
        await deps.cache.save(key, dest);
        deps.emit({ type: "cache.saved", stageId: stage.id, path: ck.path, key, at: deps.now() });
      } catch {
        // Cache write failures must never fail the run.
      }
    }
  }
}

async function runSteps(stage: IRStage, signal: AbortSignal, deps: StageDeps): Promise<StageOutcome> {
  for (const step of stage.steps) {
    if (signal.aborted) return { status: "cancelled", exitCode: null };

    const start = deps.now();
    deps.emit({ type: "step.started", stageId: stage.id, stepId: step.id, display: stepDisplay(step), at: start });

    // Per-stream partial-line buffers so each emitted line gets one timestamp (see stampLines).
    let stdoutTail = "";
    let stderrTail = "";
    const stamp = (stream: "stdout" | "stderr", chunk: string): string => {
      const clean = stripAnsi(deps.redactor.redact(chunk));
      const r = stampLines(deps.now(), stream === "stdout" ? stdoutTail : stderrTail, clean);
      if (stream === "stdout") stdoutTail = r.tail;
      else stderrTail = r.tail;
      return r.out;
    };

    const ctx: StepRunContext = {
      cwd: deps.cwd,
      env: deps.env,
      signal,
      onOutput: (stream, chunk) => {
        const out = stamp(stream, chunk);
        if (out !== "")
          deps.emit({ type: "step.output", stageId: stage.id, stepId: step.id, stream, chunk: out, at: deps.now() });
      },
      ...(step.timeout !== null ? { timeoutMs: parseDuration(step.timeout) } : {}),
      ...(stage.container !== undefined ? { container: stage.container } : {}),
      ...(deps.workspaceMount !== undefined ? { workspaceMount: deps.workspaceMount } : {}),
      ...(deps.dockerConfigDir !== undefined ? { dockerConfigDir: deps.dockerConfigDir } : {}),
      ...(deps.network !== undefined ? { network: deps.network } : {}),
      ...(deps.credentialEnv !== undefined ? { credentialEnv: deps.credentialEnv } : {}),
      ...(deps.credentialFiles !== undefined ? { credentialFiles: deps.credentialFiles } : {}),
    };

    const res = await deps.executor.run(step, ctx);
    // Flush a final line that ended without a trailing newline so it's still timestamped.
    for (const [stream, tail] of [["stdout", stdoutTail], ["stderr", stderrTail]] as const) {
      if (tail !== "")
        deps.emit({
          type: "step.output",
          stageId: stage.id,
          stepId: step.id,
          stream,
          chunk: `[${logTime(deps.now())}] ${tail}\n`,
          at: deps.now(),
        });
    }
    deps.emit({
      type: "step.finished",
      stageId: stage.id,
      stepId: step.id,
      status: res.status,
      exitCode: res.exitCode,
      durationMs: deps.now() - start,
      at: deps.now(),
    });
    if (res.status !== "success") return { status: res.status, exitCode: res.exitCode };
  }
  return { status: "success", exitCode: 0 };
}

// --- when ------------------------------------------------------------------

function shouldRun(when: WhenDescriptor, git: GitInfo): boolean {
  switch (when.kind) {
    case "always":
      return true;
    case "branch":
      return git.branch === when.equals;
    case "tag":
      return git.tag !== undefined && globMatch(when.matches, git.tag);
    case "dynamic":
      // The closure is not present in the IR; a local runtime resolves dynamic
      // conditions elsewhere. At the IR level we cannot skip — run it.
      return true;
  }
}

function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map(escapeRegExp).join(".*")}$`);
  return re.test(value);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Strip ANSI escape sequences (colors, cursor moves) so stored logs and the UI
// render as plain readable text.
// eslint-disable-next-line no-control-regex
const ANSI = /[\u001b\u009b][[\]()#;?]*(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007|(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~])/g;
export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

/** Wall-clock `HH:MM:SS` for a Jenkins-style per-line log timestamp. */
function logTime(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 8);
}

/**
 * Prefix each *complete* line in `tail + text` with `[HH:MM:SS] `, returning the
 * stamped output plus the leftover partial line to carry into the next chunk
 * (process output is not line-aligned, so a naive per-chunk prefix would split
 * mid-line). ponytail: per-(step,stream) buffering — a stdout partial held while
 * a stderr line flushes can reorder across streams; matches Jenkins' behavior.
 */
export function stampLines(at: number, tail: string, text: string): { out: string; tail: string } {
  const buf = tail + text;
  const nl = buf.lastIndexOf("\n");
  if (nl === -1) return { out: "", tail: buf };
  const prefix = `[${logTime(at)}] `;
  const out = buf.slice(0, nl).split("\n").map((l) => prefix + l).join("\n") + "\n";
  return { out, tail: buf.slice(nl + 1) };
}

function stepDisplay(step: IRStep): string {
  if (step.shell) return step.raw;
  return step.cmd !== null ? step.cmd.join(" ") : `write ${step.write.path}`;
}

// --- signal linking (parent cancel + stage timeout) ------------------------

interface LinkedSignal {
  readonly signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
}

function linkSignal(parent: AbortSignal, timeoutMs: number | undefined): LinkedSignal {
  const ctrl = new AbortController();
  let timedOut = false;
  const onParent = (): void => ctrl.abort();

  if (parent.aborted) ctrl.abort();
  else parent.addEventListener("abort", onParent, { once: true });

  let timer: NodeJS.Timeout | undefined;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    timer.unref();
  }

  return {
    signal: ctrl.signal,
    timedOut: () => timedOut,
    dispose: () => {
      if (timer) clearTimeout(timer);
      parent.removeEventListener("abort", onParent);
    },
  };
}

// --- topological order -----------------------------------------------------

/** Order stages so each runs after its `needs`. Stable w.r.t. the input order. */
export function topoSort(stages: readonly IRStage[]): IRStage[] {
  const byId = new Map(stages.map((s) => [s.id, s]));
  const indegree = new Map<string, number>(stages.map((s) => [s.id, 0]));
  const dependents = new Map<string, string[]>();

  for (const s of stages) {
    for (const need of s.needs) {
      if (!byId.has(need)) continue; // unknown need: validator's concern
      indegree.set(s.id, (indegree.get(s.id) ?? 0) + 1);
      const list = dependents.get(need) ?? [];
      list.push(s.id);
      dependents.set(need, list);
    }
  }

  const queue = stages.filter((s) => (indegree.get(s.id) ?? 0) === 0).map((s) => s.id);
  const seen = new Set<string>();
  const result: IRStage[] = [];

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(byId.get(id)!);
    for (const dep of dependents.get(id) ?? []) {
      indegree.set(dep, (indegree.get(dep) ?? 1) - 1);
      if ((indegree.get(dep) ?? 0) === 0) queue.push(dep);
    }
  }

  // Defensive: append any leftover (would only happen on a cycle in unvalidated input).
  for (const s of stages) if (!seen.has(s.id)) result.push(s);
  return result;
}
