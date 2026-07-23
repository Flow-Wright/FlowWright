/**
 * The `Executor` interface, a shared process runner, and the local-shell
 * implementation.
 *
 * An executor consumes a single IR step and runs it, streaming output and
 * returning an exit status. The Docker executor (./docker.ts) is another
 * implementation of the same interface running the same IR. Orchestration over
 * stages/ordering lives in ./run.ts; this file only runs one step.
 */
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { isWriteStep, type IRStage, type IRStep, type IRWriteStep, type OutputStream, type StepStatus } from "@flowwright/core";

export interface StepRunContext {
  /** Project root; `step.cwd` is resolved relative to it. */
  readonly cwd: string;
  /** Base environment; `step.env` is merged on top. */
  readonly env: Record<string, string>;
  /** Aborting this signal cancels the step (process-group kill). */
  readonly signal: AbortSignal;
  /** Called for each stdout/stderr chunk as it streams. */
  readonly onOutput: (stream: OutputStream, chunk: string) => void;
  /** Optional per-step timeout in ms. */
  readonly timeoutMs?: number;
  /** Container image for this step's stage (used by the Docker executor). */
  readonly container?: string;
  /**
   * Stage credential env bindings (secretText/usernamePassword). For local
   * execution these are already merged into {@link env}; the Docker executor uses
   * this to forward only these vars into the container (never the whole host env).
   */
  readonly credentialEnv?: Record<string, string>;
  /**
   * Stage credential *file* bindings (secretFile/sshPrivateKey). Each host temp
   * file is bind-mounted read-only into the container at `containerPath`, and `env`
   * (the binding's path variable) is set to that container path. Local execution
   * ignores this — the host path is already valid in {@link env}.
   */
  readonly credentialFiles?: ReadonlyArray<{ readonly hostPath: string; readonly containerPath: string; readonly env: string }>;
  /**
   * Per-run isolated `docker --config` dir (registry login for private images).
   * Overrides the executor's own config dir for this run. Local execution ignores it.
   */
  readonly dockerConfigDir?: string;
  /**
   * How the container should mount the run workspace. `bind` (default) mounts the
   * host path directly; `volume` mounts a named volume — used by a remote daemon
   * that can't see the host filesystem. Set once per run via the executor's
   * {@link StepExecutor.prepareWorkspace} hook. Local execution ignores it.
   */
  readonly workspaceMount?: WorkspaceMount;
  /**
   * Stage-scoped network the step's container should join (created by
   * {@link StepExecutor.prepareStage} when the stage declares services).
   * Overrides any executor-wide network. Local execution ignores it.
   */
  readonly network?: string;
}

/** How a container executor makes the run workspace available to a step. */
export type WorkspaceMount = { readonly kind: "bind" } | { readonly kind: "volume"; readonly name: string };

export interface StepRunResult {
  readonly status: StepStatus;
  readonly exitCode: number | null;
}

export interface StepExecutor {
  run(step: IRStep, ctx: StepRunContext): Promise<StepRunResult>;
  /**
   * Optional run-level workspace setup. An executor that can't bind-mount the host
   * workspace (a remote daemon) materializes it elsewhere and returns the mount its
   * steps should use. Omitted ⇒ the caller assumes a host bind mount. Called once,
   * after the workspace is populated (clone + setup) and before any stage runs.
   */
  prepareWorkspace?(runId: string, hostCwd: string, io: WorkspaceIo): Promise<WorkspaceMount>;
  /**
   * Optional run-level teardown paired with {@link prepareWorkspace}: copy any
   * workspace changes back to `hostCwd` (so declared `produces` are collectable) and
   * release resources. Called after the run's stages, before artifact collection.
   */
  finalizeWorkspace?(runId: string, hostCwd: string, mount: WorkspaceMount, io: WorkspaceIo): Promise<void>;
  /**
   * Optional per-stage setup, called for any stage that needs a container
   * runtime (a `container` image or `services`): start the sidecar containers
   * on a stage-scoped network — or, for a pod-based executor, the stage's pod —
   * and return the resources the stage's steps need. `setup` carries the
   * stage's resolved credential material and the run's workspace mount for
   * executors that must deliver them at stage setup (e.g. a Kubernetes Secret
   * and a PVC mount on the stage pod). A runtime whose executor lacks this
   * hook fails a service-declaring stage closed rather than silently running
   * without them.
   */
  prepareStage?(stage: IRStage, io: WorkspaceIo, setup?: StageSetup): Promise<StageResources>;
  /** Teardown paired with {@link prepareStage}: stop services, drop the network. */
  finalizeStage?(stage: IRStage, res: StageResources, io: WorkspaceIo): Promise<void>;
}

/** Per-stage setup material handed to {@link StepExecutor.prepareStage}:
 * resolved credentials (same shapes as {@link StepRunContext.credentialEnv}/
 * `credentialFiles`) and the run's workspace mount. */
export interface StageSetup {
  readonly credentialEnv?: Record<string, string>;
  readonly credentialFiles?: ReadonlyArray<{ readonly hostPath: string; readonly containerPath: string; readonly env: string }>;
  readonly workspaceMount?: WorkspaceMount;
  /** Host workspace root, for executors that seed per-stage storage from it. */
  readonly cwd?: string;
}

/** Stage-scoped resources created by {@link StepExecutor.prepareStage}. */
export interface StageResources {
  /** Network the stage's step containers should join to reach the services.
   * A pod-based executor puts its stage-pod name here — the pod *is* the
   * stage's shared network namespace — so steps find it via `ctx.network`. */
  readonly network?: string;
  /** Started service container names/ids (or other named resources such as a
   * per-stage secret), for teardown. */
  readonly serviceIds?: readonly string[];
}

/** Progress/log sink + cancellation for the workspace lifecycle hooks. */
export interface WorkspaceIo {
  readonly log: (line: string) => void;
  readonly signal: AbortSignal;
}

const KILL_GRACE_MS = 2_000;

/** A process to spawn, plus the lifecycle hooks the runner needs. */
export interface ProcessSpec {
  /** Executable (no-shell) or the full command line (shell). */
  file: string;
  /** argv (empty for the shell form). */
  args: string[];
  useShell: boolean;
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  onOutput: (stream: OutputStream, chunk: string) => void;
  timeoutMs?: number;
  /** Extra cleanup on cancel/timeout (e.g. `docker kill`). */
  onKill?: () => void;
}

/**
 * Spawn a process detached (its own group), stream output, and resolve a status.
 * Handles cancellation, timeout, and process-group kill. Shared by the local and
 * Docker executors.
 */
export function runProcess(spec: ProcessSpec): Promise<StepRunResult> {
  return new Promise<StepRunResult>((settle) => {
    const child = spec.useShell
      ? spawn(spec.file, { cwd: spec.cwd, env: spec.env, shell: true, detached: true })
      : spawn(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, shell: false, detached: true });

    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;

    const killGroup = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig); // negative pid → the process group
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* already gone */
        }
      }
    };

    const escalate = (): void => {
      killGroup("SIGTERM");
      spec.onKill?.();
      killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };

    const onAbort = (): void => {
      cancelled = true;
      escalate();
    };

    const cleanup = (): void => {
      if (killTimer) clearTimeout(killTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      spec.signal.removeEventListener("abort", onAbort);
    };

    if (spec.signal.aborted) onAbort();
    else spec.signal.addEventListener("abort", onAbort, { once: true });

    if (spec.timeoutMs !== undefined) {
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        escalate();
      }, spec.timeoutMs);
      deadlineTimer.unref();
    }

    child.stdout?.on("data", (b: Buffer) => spec.onOutput("stdout", b.toString()));
    child.stderr?.on("data", (b: Buffer) => spec.onOutput("stderr", b.toString()));

    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      spec.onOutput("stderr", `${err.message}\n`);
      settle({ status: "failed", exitCode: null });
    });

    child.on("close", (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        spec.onOutput("stderr", `step timed out after ${spec.timeoutMs}ms\n`);
        settle({ status: "failed", exitCode: null });
      } else if (cancelled) {
        settle({ status: "cancelled", exitCode: null });
      } else {
        const exitCode = code ?? (sig !== null ? 1 : 0);
        settle({ status: exitCode === 0 ? "success" : "failed", exitCode });
      }
    });
  });
}

/**
 * Runs steps as local processes. No-shell steps (`shell: false`) spawn argv
 * directly — no quoting, no injection. Raw steps (`shell: true`) run through the
 * platform shell. Ignores `ctx.container` (host execution).
 */
export class LocalShellExecutor implements StepExecutor {
  run(step: IRStep, ctx: StepRunContext): Promise<StepRunResult> {
    if (isWriteStep(step)) return writeStep(step, ctx);
    const base = {
      cwd: resolve(ctx.cwd, step.cwd),
      env: { ...ctx.env, ...step.env },
      signal: ctx.signal,
      onOutput: ctx.onOutput,
      ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    };
    return runProcess(
      step.shell ? { ...base, file: step.raw, args: [], useShell: true } : { ...base, file: step.cmd[0] ?? "", args: step.cmd.slice(1), useShell: false },
    );
  }
}

/**
 * Materialize a file-write step: resolve the path under the step's cwd, refuse
 * any path that escapes it, and write the bytes directly (no process, no shell).
 * Shared by the local and Docker executors — both mount the same workspace.
 */
export async function writeStep(step: IRWriteStep, ctx: StepRunContext): Promise<StepRunResult> {
  const root = resolve(ctx.cwd, step.cwd);
  const dest = resolve(root, step.write.path);
  if (dest !== root && !dest.startsWith(root + sep)) {
    ctx.onOutput("stderr", `refusing to write outside the workspace: ${step.write.path}\n`);
    return { status: "failed", exitCode: 1 };
  }
  try {
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, step.write.content, step.write.mode !== undefined ? { mode: step.write.mode } : {});
    return { status: "success", exitCode: 0 };
  } catch (err) {
    ctx.onOutput("stderr", `${(err as Error).message}\n`);
    return { status: "failed", exitCode: 1 };
  }
}
