/**
 * Docker executor: runs a step's command inside `ctx.container` via `docker run`,
 * mounting the run workspace at /workspace. Steps without a container fall back to
 * local execution, so one executor can run a mixed pipeline.
 *
 * The container is named so it can be `docker kill`ed on cancel/timeout (a killed
 * `docker run` client would otherwise orphan the container).
 *
 * Remote mode (`host`/`context` set) targets a remote daemon that can't see the
 * host filesystem: the workspace is shipped into a per-run named volume via
 * `docker cp` (the {@link StepExecutor.prepareWorkspace}/`finalizeWorkspace` hooks),
 * and steps mount that volume instead of a host path.
 */
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { posix, resolve } from "node:path";
import { promisify } from "node:util";
import { isWriteStep, type IRService, type IRStage, type IRStep } from "@flowwright/core";
import { LocalShellExecutor, runProcess, writeStep, type StageResources, type StepExecutor, type StepRunContext, type StepRunResult, type WorkspaceIo, type WorkspaceMount } from "./executor.js";

const MOUNT = "/workspace";
/** Tiny image used only to shuttle files in/out of a remote volume via `docker cp`. */
const CP_IMAGE = "alpine";
/** How long a service container may take to become ready (covers image pulls). */
const SERVICE_READY_TIMEOUT_MS = 120_000;
const execFileP = promisify(execFile);

/** Is a working Docker daemon reachable? Shared by the CLI and the worker host. */
export function isDockerAvailable(): boolean {
  try {
    return spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/** Per-worker Docker settings, fixed for the executor's lifetime. */
export interface DockerExecutorOptions {
  /** `docker --config <dir>` — an isolated auth/config dir (registry login) so a
   * shared worker never mutates the host's global `~/.docker/config.json`. */
  readonly configDir?: string;
  /** `--user` value (e.g. `1000:1000`) so container writes into the bind-mounted
   * workspace are owned by the worker user, not root. Omit to run as the image's
   * default user. */
  readonly user?: string;
  /** `--pull` policy for `docker run` (`missing` | `always` | `never`). */
  readonly pull?: string;
  /** `--cpus` limit (e.g. `"2"`). */
  readonly cpus?: string;
  /** `--memory` limit (e.g. `"512m"`). */
  readonly memory?: string;
  /** `--network` to attach containers to (e.g. `"host"` or a user network). */
  readonly network?: string;
  /** `DOCKER_HOST` for the docker CLI (e.g. `ssh://user@host` / `tcp://host:2376`).
   * Presence puts the executor in remote mode (volume-shipped workspace). */
  readonly host?: string;
  /** `docker --context <name>` — an alternative to {@link host}; also ⇒ remote mode. */
  readonly context?: string;
}

export class DockerExecutor implements StepExecutor {
  private readonly local = new LocalShellExecutor();
  constructor(private readonly opts: DockerExecutorOptions = {}) {}

  private get remote(): boolean {
    return this.opts.host !== undefined || this.opts.context !== undefined;
  }

  /** Global docker flags (context + config dir) that precede a subcommand. */
  private globalArgs(configDir?: string): string[] {
    return [
      ...(this.opts.context !== undefined ? ["--context", this.opts.context] : []),
      ...(configDir !== undefined ? ["--config", configDir] : []),
    ];
  }

  private childEnv(base: Record<string, string>): Record<string, string> {
    return this.opts.host !== undefined ? { ...base, DOCKER_HOST: this.opts.host } : base;
  }

  run(step: IRStep, ctx: StepRunContext): Promise<StepRunResult> {
    // The workspace is mounted (bind or volume), so a host-side write lands in the container.
    if (isWriteStep(step)) return writeStep(step, ctx);
    if (ctx.container === undefined) return this.local.run(step, ctx);

    const name = `flowwright-${randomBytes(6).toString("hex")}`;
    const configDir = ctx.dockerConfigDir ?? this.opts.configDir;
    // A stage-scoped service network takes precedence over the worker-wide one.
    const network = ctx.network ?? this.opts.network;
    const runArgs = buildDockerArgs(step, {
      image: ctx.container,
      projectRoot: resolve(ctx.cwd),
      name,
      workspaceMount: ctx.workspaceMount ?? { kind: "bind" },
      ...(ctx.credentialEnv !== undefined ? { credentialEnv: ctx.credentialEnv } : {}),
      ...(ctx.credentialFiles !== undefined ? { credentialFiles: ctx.credentialFiles } : {}),
      ...(this.opts.user !== undefined ? { user: this.opts.user } : {}),
      ...(this.opts.pull !== undefined ? { pull: this.opts.pull } : {}),
      ...(this.opts.cpus !== undefined ? { cpus: this.opts.cpus } : {}),
      ...(this.opts.memory !== undefined ? { memory: this.opts.memory } : {}),
      ...(network !== undefined ? { network } : {}),
    });
    return runProcess({
      file: "docker",
      args: [...this.globalArgs(configDir), ...runArgs],
      useShell: false,
      cwd: resolve(ctx.cwd),
      env: this.childEnv(ctx.env),
      signal: ctx.signal,
      onOutput: ctx.onOutput,
      onKill: () => dockerKill(name, this.globalArgs(configDir), this.childEnv(ctx.env)),
      ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    });
  }

  /** Local mode → host bind mount (unchanged). Remote → ship the workspace into a
   * per-run named volume via `docker cp` and mount that. */
  async prepareWorkspace(runId: string, hostCwd: string, io: WorkspaceIo): Promise<WorkspaceMount> {
    if (!this.remote) return { kind: "bind" };
    const name = `fw-ws-${runId}`;
    io.log(`shipping workspace to remote volume ${name}`);
    await this.dx(["volume", "create", name], io.signal);
    await this.withHelper(name, io.signal, (helper) => this.dx(["cp", `${resolve(hostCwd)}/.`, `${helper}:${MOUNT}`], io.signal));
    return { kind: "volume", name };
  }

  /** Remote → copy the volume's contents back to the host (so `produces` are
   * collectable) and drop the volume. Best-effort; never throws. */
  async finalizeWorkspace(runId: string, hostCwd: string, mount: WorkspaceMount, io: WorkspaceIo): Promise<void> {
    if (mount.kind !== "volume") return;
    try {
      io.log(`retrieving workspace from remote volume ${mount.name}`);
      await this.withHelper(mount.name, io.signal, (helper) => this.dx(["cp", `${helper}:${MOUNT}/.`, resolve(hostCwd)], io.signal));
    } catch {
      /* best-effort: outputs are collected on a best-effort basis */
    }
    await this.dx(["volume", "rm", "-f", mount.name], io.signal).catch(() => {});
  }

  /** Start the stage's service (sidecar) containers on a fresh stage-scoped
   * network and wait until each is ready; step containers join the network and
   * reach each service by its name. Ready = the image's HEALTHCHECK reports
   * `healthy`, or (no healthcheck) the container is `running`. */
  async prepareStage(stage: IRStage, io: WorkspaceIo): Promise<StageResources> {
    // Container stages without services need no stage-scoped resources here.
    if (stage.services === undefined || stage.services.length === 0) return {};
    const network = `fw-net-${randomBytes(6).toString("hex")}`;
    await this.dx(["network", "create", network], io.signal);
    const serviceIds: string[] = [];
    try {
      for (const svc of stage.services ?? []) {
        const name = `fw-svc-${svc.name}-${randomBytes(4).toString("hex")}`;
        io.log(`starting service "${svc.name}" (${svc.image})`);
        await this.dx(["run", ...buildServiceArgs(svc, { name, network, ...(this.opts.pull !== undefined ? { pull: this.opts.pull } : {}) })], io.signal);
        serviceIds.push(name);
        await this.waitForService(svc.name, name, io);
      }
    } catch (e) {
      await this.teardownStage(serviceIds, network, io);
      throw e;
    }
    return { network, serviceIds };
  }

  /** Best-effort: remove the service containers, then the network. */
  async finalizeStage(_stage: IRStage, res: StageResources, io: WorkspaceIo): Promise<void> {
    await this.teardownStage(res.serviceIds ?? [], res.network, io);
  }

  /** Poll a service container until it is ready, its image's healthcheck fails
   * terminally, or it exits — surfacing its last log lines on failure. */
  private async waitForService(service: string, container: string, io: WorkspaceIo): Promise<void> {
    const deadline = Date.now() + SERVICE_READY_TIMEOUT_MS;
    // `.State.Health` exists only when the image defines a HEALTHCHECK.
    const fmt = "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}";
    for (;;) {
      if (io.signal.aborted) throw new Error(`aborted while waiting for service "${service}"`);
      const state = (await this.dxOut(["inspect", "-f", fmt, container], io.signal).catch(() => "starting")).trim();
      if (state === "healthy" || state === "running") {
        io.log(`service "${service}" is ready (${state})`);
        return;
      }
      if (state === "exited" || state === "dead" || state === "unhealthy") {
        const logs = await this.dxOut(["logs", "--tail", "20", container], io.signal).catch(() => "");
        throw new Error(`service "${service}" is ${state}${logs.trim().length > 0 ? `:\n${logs.trim()}` : ""}`);
      }
      if (Date.now() > deadline) throw new Error(`service "${service}" was not ready within ${SERVICE_READY_TIMEOUT_MS / 1000}s (state: ${state})`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  private async teardownStage(serviceIds: readonly string[], network: string | undefined, io: WorkspaceIo): Promise<void> {
    for (const id of serviceIds) await this.dx(["rm", "-f", id], io.signal).catch(() => {});
    if (network !== undefined) await this.dx(["network", "rm", network], io.signal).catch(() => {});
  }

  /** Run `docker cp` against a volume by attaching a throwaway (created, not started)
   * helper container that mounts it, then removing the container. */
  private async withHelper(volume: string, signal: AbortSignal, body: (helper: string) => Promise<void>): Promise<void> {
    const helper = `fw-cp-${randomBytes(4).toString("hex")}`;
    await this.dx(["create", "--name", helper, "-v", `${volume}:${MOUNT}`, CP_IMAGE], signal);
    try {
      await body(helper);
    } finally {
      await this.dx(["rm", "-f", helper], signal).catch(() => {});
    }
  }

  private async dx(args: string[], signal: AbortSignal): Promise<void> {
    await this.dxOut(args, signal);
  }

  /** Like {@link dx}, returning the command's stdout. */
  private async dxOut(args: string[], signal: AbortSignal): Promise<string> {
    const { stdout } = await execFileP("docker", [...this.globalArgs(this.opts.configDir), ...args], { env: this.childEnv(process.env as Record<string, string>), signal });
    return stdout;
  }
}

export interface DockerRunArgs {
  image: string;
  projectRoot: string;
  name: string;
  /** How to mount the workspace: host bind (default) or a named volume (remote). */
  workspaceMount?: WorkspaceMount;
  credentialEnv?: Record<string, string>;
  credentialFiles?: ReadonlyArray<{ hostPath: string; containerPath: string; env: string }>;
  user?: string;
  pull?: string;
  cpus?: string;
  memory?: string;
  network?: string;
}

/** `docker run` argv (after `run`) for one service container. Pure, for
 * testability. No `--rm`: a crashed service must survive for `docker logs`
 * diagnostics — teardown removes it with `rm -f`. */
export function buildServiceArgs(svc: IRService, o: { name: string; network: string; pull?: string }): string[] {
  return [
    "-d",
    "--name",
    o.name,
    "--network",
    o.network,
    "--network-alias",
    svc.name,
    ...(o.pull !== undefined ? [`--pull=${o.pull}`] : []),
    ...Object.entries(svc.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    svc.image,
    ...(svc.args ?? []),
  ];
}

/** Build the `docker run …` argv for a step. Pure, for testability. */
export function buildDockerArgs(step: IRStep, o: DockerRunArgs): string[] {
  const workdir = step.cwd === "." || step.cwd === "" ? MOUNT : posix.join(MOUNT, step.cwd.split("\\").join("/"));
  const files = o.credentialFiles ?? [];
  // Forward step env plus the stage's credential env bindings — never the whole
  // host env. File bindings are pointed at their in-container mount path.
  const fileEnv = Object.fromEntries(files.map((f) => [f.env, f.containerPath]));
  const envArgs = Object.entries({ ...o.credentialEnv, ...step.env, ...fileEnv }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const mountArgs = files.flatMap((f) => ["-v", `${f.hostPath}:${f.containerPath}:ro`]);
  // The workspace source: a host path (bind) or a named volume (remote daemon).
  const mount = o.workspaceMount ?? { kind: "bind" };
  const wsSource = mount.kind === "volume" ? mount.name : o.projectRoot;
  // Set the entrypoint explicitly so an image that defines its own ENTRYPOINT
  // doesn't turn our command into arguments to it. Shell → `sh -c <raw>`;
  // exec → run the binary directly.
  const entrypoint = step.shell ? "sh" : step.cmd?.[0] ?? "";
  const command = step.shell ? ["-c", step.raw] : (step.cmd ?? []).slice(1);

  return [
    "run",
    "--rm",
    "--name",
    o.name,
    ...(o.user !== undefined ? ["--user", o.user] : []),
    ...(o.pull !== undefined ? [`--pull=${o.pull}`] : []),
    ...(o.cpus !== undefined ? ["--cpus", o.cpus] : []),
    ...(o.memory !== undefined ? ["--memory", o.memory] : []),
    ...(o.network !== undefined ? ["--network", o.network] : []),
    "-w",
    workdir,
    "-v",
    `${wsSource}:${MOUNT}`,
    ...mountArgs,
    ...envArgs,
    "--entrypoint",
    entrypoint,
    o.image,
    ...command,
  ];
}

function dockerKill(name: string, globalArgs: string[], env: Record<string, string>): void {
  execFile("docker", [...globalArgs, "kill", name], { env }, () => {
    /* best-effort: the container may already be gone */
  });
}
