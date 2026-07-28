/**
 * Project execution: the core CI-server loop. Given a project (git repo + ref),
 * the server checks it out, runs a setup/install step, loads its `pipeline.ts`
 * into the IR, validates + policy-gates it, runs it, and records the run —
 * associated with the project.
 *
 * Shared by HTTP project triggers, schedule triggers, and webhook triggers.
 */
import { exec, execFile, spawnSync } from "node:child_process";
import { newId } from "./ids.js";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluatePolicy, evaluateRoutingPolicy, stageNeedsContainerRuntime, validateExecutionPlan, type ExecEvent, type IRStage, type Policy, type PolicyViolation, type RunStatus } from "@flowwright/core";
import {
  FileArtifactStore,
  FileCacheStore,
  FileLogStore,
  LocalShellExecutor,
  collectArtifacts,
  createEventLogSubscriber,
  createHistorySubscriber,
  loadPlan,
  runPlan,
  type ArtifactStore,
  type CacheStore,
  type CredentialRow,
  type LogStore,
  type ProjectRow,
  type ResolvedCredentialFile,
  type ResolvedStageCredentials,
  type RunStore,
  type StageCredentialResolver,
  type StepExecutor,
} from "@flowwright/runtime";
import { createMutableRedactor } from "./secrets.js";
import { CredentialProviderError, createDefaultProviderRegistry, type CredentialProviderRegistry } from "./credential-providers.js";

export class PolicyError extends Error {
  constructor(readonly violations: PolicyViolation[]) {
    super("policy violation");
    this.name = "PolicyError";
  }
}

export interface RunProjectOptions {
  store: RunStore;
  logsRoot: string;
  /** Where collected artifact bytes go. Default: filesystem under `logsRoot`. */
  artifactStore?: ArtifactStore;
  /** Where per-stage logs are uploaded after the run. Default: none —
   * logs already live on the local filesystem the history subscriber wrote them to. */
  logStore?: LogStore;
  /** Shared build cache. Default: filesystem cache under the data dir. */
  cacheStore?: CacheStore;
  policy?: Policy;
  executor?: StepExecutor;
  env?: Record<string, string>;
  genId?: () => string;
  /** Who/what started this run (recorded for attribution). */
  triggeredBy?: string;
  /** Branch to check out, overriding the project's configured branch (manual "run against
   * branch"). Ignored when a `checkout.sha` is present (SCM runs pin the event commit). */
  branch?: string;
  /** Extra event sink (e.g. SSE) composed with history recording. */
  emit?: (event: ExecEvent) => void;
  /** Phase progress (clone/setup/load) for the caller to surface. */
  log?: (line: string) => void;
  /** Abort checkout, setup, or execution during cancellation/shutdown. */
  signal?: AbortSignal;
  /** Identity of the executing worker, recorded on the durable event log. */
  workerId?: string;
  /** The worker's *server-trusted* labels — the privileged label set that
   * gates label-restricted credentials  and production routing. Self-asserted
   * worker labels are deliberately excluded: they never satisfy a privileged gate. */
  workerLabels?: string[];
  /** Whether the executing worker authenticated against a server-owned identity
   *. Required for production routing; defaults to untrusted (fail closed). */
  workerTrusted?: boolean;
  /** Key to decrypt this project's secrets and inject them (redacted in output). */
  secretKey?: Buffer;
  /** Credential providers. Defaults to builtin/env/file. */
  credentialProviders?: CredentialProviderRegistry;
  /** Per-credential external-provider lookup timeout (ms). */
  credentialProviderTimeoutMs?: number;
  /** Shared cache root. Defaults to `<dataDir>/cache` (sibling of logsRoot)
   * so the cache persists across runs and is shared by every worker — unlike the
   * ephemeral per-workspace default. */
  cacheRoot?: string;
  /** Provider-triggered checkout: a short-lived read-only token +
   * the immutable event SHA + optional clone URL override. The token is registered
   * for redaction and passed to git via an ephemeral header (never persisted). */
  checkout?: { token?: string; username?: string; sha?: string; cloneUrl?: string };
  /** Outbound proxy env for the clone/fetch child only. Computed per
   * repo URL (honors bypass). Supplied only to git's ephemeral environment —
   * never the daemon's global env, setup/stage env, or command arguments. */
  gitProxyEnv?: (repoUrl: string) => Record<string, string>;
  /** Dry-run "validate": clone → setup → load → validate → policy → routing, then
   * stop before executing any stage. The run row lands terminal `success` if the
   * pipeline produced a valid, policy-clean IR; the usual `throw` on a bad plan
   * makes it terminal `failed`. No stages run, no artifacts/logs are collected. */
  dryRun?: boolean;
}

export interface RunProjectResult {
  runId: string;
  status: RunStatus;
  exitCode: number;
}

/** Whether a workspace's stored artifacts have reached its quota. Null
 * quota = unlimited. Used to gate post-run artifact collection. */
export async function isWorkspaceArtifactQuotaExceeded(store: RunStore, workspaceId: string): Promise<boolean> {
  const ws = await store.getWorkspace(workspaceId);
  if (ws === null || ws.artifactQuotaBytes === null) return false;
  const usage = await store.workspaceUsage(workspaceId);
  return usage.artifactBytes >= ws.artifactQuotaBytes;
}

export async function runProject(project: ProjectRow, opts: RunProjectOptions): Promise<RunProjectResult> {
  const runId = (opts.genId ?? defaultGenId)();
  const workdir = await mkdtemp(join(tmpdir(), "fw-project-"));
  const log = opts.log ?? (() => {});
  // Per-run docker `--config` dir for private-registry logins (cleaned up in finally).
  let dockerConfigDir: string | undefined;

  // An incremental redactor masks every credential value before it reaches
  // logs/events. Stage-declared credential values are registered just-in-time
  // by the runtime; nothing is injected implicitly into the run environment.
  const baseEnv = opts.env ?? {};
  const redactor = createMutableRedactor();
  const runEnv = baseEnv;
  const redactSetup = (t: string): string => redactor.redact(t);

  // Resolve only the credentials a stage declares, into that stage's env only.
  const resolveStageCredentials = makeCredentialResolver({
    store: opts.store,
    secretKey: opts.secretKey,
    providers: opts.credentialProviders ?? createDefaultProviderRegistry(),
    providerEnv: { ...(process.env as Record<string, string>), ...(opts.env ?? {}) },
    projectId: project.id,
    workspaceId: project.workspaceId,
    runId,
    actor: opts.triggeredBy ?? "system",
    workerLabels: opts.workerLabels ?? [],
    ...(opts.credentialProviderTimeoutMs !== undefined ? { providerTimeoutMs: opts.credentialProviderTimeoutMs } : {}),
    ...(opts.workerId !== undefined ? { workerId: opts.workerId } : {}),
  });

  try {
    // Register the short-lived checkout token for redaction BEFORE git runs, so it
    // can never surface in clone output/errors, logs, or events.
    if (opts.checkout?.token) redactor.register([opts.checkout.token]);
    const cloneUrl = opts.checkout?.cloneUrl ?? project.repo;
    const checkoutSha = opts.checkout?.sha;
    // The branch to build: a manual "run against branch" override, else the project's configured
    // branch (null → the repo's default HEAD). SCM runs pin the event SHA, so branch is moot there.
    const effectiveBranch = opts.branch ?? project.branch;
    log(`cloning ${cloneUrl}${checkoutSha ? `@${checkoutSha.slice(0, 12)}` : effectiveBranch ? `@${effectiveBranch}` : ""}`);
    // Proxy env for the clone/fetch child only (never the daemon/setup/stage env).
    const proxyEnv = opts.gitProxyEnv?.(cloneUrl);
    if (proxyEnv !== undefined) redactor.register(Object.values(proxyEnv));
    await gitCheckout(
      { repo: cloneUrl, branch: effectiveBranch, dest: workdir, ...(checkoutSha !== undefined ? { sha: checkoutSha } : {}), ...(opts.checkout?.token !== undefined ? { token: opts.checkout.token, username: opts.checkout.username ?? "x-access-token" } : {}) },
      opts.signal,
      redactSetup,
      proxyEnv,
    );

    const setup = project.setup ?? (await detectInstall(workdir));
    if (setup.length > 0) {
      log(`setup: ${setup}`);
      await shell(setup, workdir, runEnv, opts.signal, redactSetup);
    }

    log(`loading ${project.file}`);
    const plan = await loadPlan(join(workdir, project.file));

    const validation = validateExecutionPlan(plan);
    if (!validation.ok) throw new Error(`invalid plan: ${validation.errors[0]?.message ?? "validation failed"}`);

    const policyResult = evaluatePolicy(validation.plan, opts.policy ?? {});
    if (!policyResult.ok) throw new PolicyError(policyResult.violations);

    // Apply routing policy: gate the run's required labels/capabilities, force the
    // docker capability for container plans, and restrict production routing by
    // branch/tag. Operates on routing metadata + the IR + git — never secrets.
    const routingResult = evaluateRoutingPolicy(
      {
        requiredLabels: project.requiredLabels,
        requiredCapabilities: project.requiredCapabilities,
        hasContainerStages: validation.plan.stages.some(stageNeedsContainerRuntime),
        ...(effectiveBranch !== null ? { branch: effectiveBranch } : {}),
        workerTrusted: opts.workerTrusted ?? false,
        workerTrustedLabels: opts.workerLabels ?? [],
      },
      opts.policy ?? {},
    );
    if (!routingResult.ok) throw new PolicyError(routingResult.violations);

    const history = createHistorySubscriber({
      store: opts.store,
      logsDir: opts.logsRoot,
      genId: () => runId,
      projectId: project.id,
      ...(opts.triggeredBy !== undefined ? { triggeredBy: opts.triggeredBy } : {}),
      ...(effectiveBranch !== null || opts.checkout?.sha !== undefined
        ? { git: { ...(effectiveBranch !== null ? { branch: effectiveBranch } : {}), ...(opts.checkout?.sha !== undefined ? { sha: opts.checkout.sha } : {}) } }
        : {}),
    });
    // Durable ordered event log (cross-process live streaming + reconnect),
    // composed with metadata recording and any live sink (SSE).
    const eventLog = createEventLogSubscriber({
      store: opts.store,
      runId,
      ...(opts.workerId !== undefined ? { workerId: opts.workerId } : {}),
    });
    const emit = (e: ExecEvent): void => {
      history(e);
      eventLog(e);
      opts.emit?.(e);
    };

    // Dry-run "validate": the plan cloned, loaded, and passed validation + policy
    // + routing above (any failure already threw). Emit a synthetic started/finished
    // pair — the run row only lands on those events, and runPlan (which normally
    // emits them) is skipped — then return without executing a single stage.
    if (opts.dryRun) {
      const at = Date.now();
      log("validation passed");
      emit({ type: "run.started", plan: validation.plan, at });
      emit({ type: "run.finished", status: "success", exitCode: 0, durationMs: Date.now() - at, at: Date.now() });
      return { runId, status: "success", exitCode: 0 };
    }

    // Shared, persistent cache: the configured store (a remote/S3 cache shared
    // across hosts), else the filesystem cache rooted in the data dir
    // (not the ephemeral workspace) so a path cached by one run is restorable by
    // the next.
    const cache = opts.cacheStore ?? new FileCacheStore(opts.cacheRoot ?? join(dirname(opts.logsRoot), "cache"));

    const executor: StepExecutor = opts.executor ?? new LocalShellExecutor();
    const hasContainers = validation.plan.stages.some(stageNeedsContainerRuntime);

    // Per-run private-registry logins (Phase C): resolve `docker-registry/<host>`
    // credentials from the project/workspace store into an isolated `--config` dir.
    if (hasContainers) {
      dockerConfigDir = await loginRunRegistries(project, opts, redactor, log, opts.signal ?? new AbortController().signal);
    }

    // Run-level workspace setup: a remote executor ships the workspace into a
    // volume and tells steps to mount it; local execution uses the host bind.
    const wsIo = { log, signal: opts.signal ?? new AbortController().signal };
    const workspaceMount = executor.prepareWorkspace ? await executor.prepareWorkspace(runId, workdir, wsIo) : ({ kind: "bind" } as const);

    const result = await runPlan(validation.plan, {
      emit,
      cwd: workdir,
      env: runEnv,
      cache,
      executor,
      redact: redactor,
      resolveStageCredentials,
      workspaceMount,
      ...(dockerConfigDir !== undefined ? { dockerConfigDir } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });

    // Copy a remote workspace back to the host before collecting artifacts.
    if (executor.finalizeWorkspace) await executor.finalizeWorkspace(runId, workdir, workspaceMount, wsIo);

    // Collect declared outputs into the shared per-run artifacts dir with
    // integrity metadata, so they're retrievable without worker FS access.
    // Best-effort: artifact failures never fail the run.: when the workspace
    // is over its artifact storage quota, skip collection (existing data is kept).
    try {
      if (await isWorkspaceArtifactQuotaExceeded(opts.store, project.workspaceId)) {
        await opts.store.appendAudit({ at: Date.now(), actor: opts.triggeredBy ?? "system", action: "workspace.quota.exceeded", target: project.workspaceId, workspaceId: project.workspaceId, details: JSON.stringify({ runId, kind: "artifacts" }) });
      } else {
        const collected = await collectArtifacts({
          store: opts.artifactStore ?? new FileArtifactStore(opts.logsRoot),
          runId,
          cwd: workdir,
          stages: validation.plan.stages,
        });
        const at = Date.now();
        for (const a of collected) {
          await opts.store.addArtifact({ runId, stageId: a.stageId, name: a.name, sizeBytes: a.sizeBytes, sha256: a.sha256, createdAt: at });
        }
      }
    } catch {
      /* artifacts are best-effort */
    }

    // Upload per-stage logs to a remote LogStore. The history
    // subscriber already streamed them to local scratch during execution; for a
    // remote store we copy each up so the server can serve them without worker FS
    // access. Filesystem (the default, `logStore` unset) needs no upload.
    if (opts.logStore !== undefined) {
      try {
        const local = new FileLogStore(opts.logsRoot);
        for (const s of validation.plan.stages) {
          const size = await local.stageSize(runId, s.id);
          if (size === null || size === 0) continue;
          await opts.logStore.putStage(runId, s.id, await local.readStageRange(runId, s.id, 0, size));
        }
      } catch {
        /* logs are best-effort */
      }
    }

    return { runId, status: result.status, exitCode: result.exitCode };
  } finally {
    await cleanupWorkspace(workdir);
    if (dockerConfigDir !== undefined) await rm(dockerConfigDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Log into private registries declared as `docker-registry/<host>` credentials in
 * the project/workspace store, into a per-run isolated `--config` dir. Returns the
 * dir (or undefined if none). Values are registered with the redactor and never
 * logged; a login failure is logged but never fails the run (the pull will surface it). */
async function loginRunRegistries(
  project: ProjectRow,
  opts: RunProjectOptions,
  redactor: ReturnType<typeof createMutableRedactor>,
  log: (line: string) => void,
  signal: AbortSignal,
): Promise<string | undefined> {
  const providers = opts.credentialProviders ?? createDefaultProviderRegistry();
  const providerEnv = { ...(process.env as Record<string, string>), ...(opts.env ?? {}) };
  const prefix = "docker-registry/";
  const creds = [
    ...(await opts.store.listCredentials({ scopeKind: "project", scopeRef: project.id })),
    ...(await opts.store.listCredentials({ scopeKind: "workspace", scopeRef: project.workspaceId })),
  ].filter((c) => c.type === "usernamePassword" && c.name.startsWith(prefix));
  if (creds.length === 0) return undefined;

  const configDir = await mkdtemp(join(tmpdir(), "fw-dockercfg-"));
  for (const cred of creds) {
    const host = cred.name.slice(prefix.length);
    let value: string;
    try {
      value = await providers.resolve(cred, { signal, ...(opts.secretKey !== undefined ? { secretKey: opts.secretKey } : {}), env: providerEnv });
    } catch {
      log(`registry ${host}: credential unavailable`);
      continue;
    }
    const f = parseCredentialFields(value);
    const user = f["username"];
    const pass = f["password"];
    if (typeof user !== "string" || typeof pass !== "string") {
      log(`registry ${host}: credential is not username/password`);
      continue;
    }
    redactor.register([user, pass]);
    const res = spawnSync("docker", ["--config", configDir, "login", host, "-u", user, "--password-stdin"], { input: pass, encoding: "utf8" });
    if (res.status === 0) {
      log(`logged in to registry ${host}`);
      opts.store.touchCredentialUse(cred.id, Date.now());
    } else {
      log(`registry ${host} login failed (exit ${res.status ?? "signal"})`);
    }
  }
  return configDir;
}

/** Remove the ephemeral run workspace. A container stage that ran as root (an
 * operator opt-out of uid mapping) can leave root-owned files the worker user
 * can't delete; fall back to a throwaway container that removes them. */
async function cleanupWorkspace(workdir: string): Promise<void> {
  try {
    await rm(workdir, { recursive: true, force: true });
  } catch {
    await new Promise<void>((resolve) => {
      execFile("docker", ["run", "--rm", "-v", `${workdir}:/w`, "alpine", "sh", "-c", "rm -rf /w/..?* /w/.[!.]* /w/*"], () => resolve());
    });
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}

interface CredentialResolverDeps {
  store: RunStore;
  secretKey: Buffer | undefined;
  providers: CredentialProviderRegistry;
  providerEnv: Record<string, string>;
  providerTimeoutMs?: number;
  projectId: string;
  workspaceId: string;
  runId: string;
  actor: string;
  workerLabels: string[];
  workerId?: string;
}

/** A `project:<id>` / `workspace:<id>` / `instance` label for non-sensitive audit. */
function scopeLabel(c: CredentialRow): string {
  return c.scopeKind === "project" || c.scopeKind === "workspace" ? `${c.scopeKind}:${c.scopeRef ?? ""}` : c.scopeKind;
}

/**
 * Build the just-in-time credential resolver passed to the runtime. For each
 * credential a stage declares (referenced by name), it resolves the value from
 * the built-in encrypted store — project scope first, then instance — decrypts
 * it in memory, binds it to the requested env var, and emits a non-sensitive
 * `credential.use` audit. Fail-closed: a missing/unauthorized/undecryptable
 * credential emits `credential.resolve_failed` and rejects, failing the stage.
 * Values never enter the IR, events, logs, or audit.
 */
function makeCredentialResolver(d: CredentialResolverDeps): StageCredentialResolver {
  return async (stage: IRStage, ctx: { readonly signal: AbortSignal }): Promise<ResolvedStageCredentials> => {
    const env: Record<string, string> = {};
    const files: ResolvedCredentialFile[] = [];
    const values: string[] = [];
    for (const ref of stage.credentials ?? []) {
      const cred =
        // Resolution precedence: project overrides workspace overrides
        // instance — the most specific scope wins.
        (await d.store.getCredentialByName("project", d.projectId, ref.id)) ??
        (await d.store.getCredentialByName("workspace", d.workspaceId, ref.id)) ??
        (await d.store.getCredentialByName("instance", null, ref.id));

      const auditFail = async (reason: string): Promise<Error> => {
        await d.store.appendAudit({
          at: Date.now(),
          actor: d.actor,
          action: "credential.resolve_failed",
          target: ref.id,
          // Scoped, or the row only ever reaches the instance audit log — the
          // workspace activity page filters on this column, not on details.
          workspaceId: d.workspaceId,
          details: JSON.stringify({
            credentialId: cred?.id ?? null,
            name: ref.id,
            type: ref.type,
            scope: cred ? scopeLabel(cred) : null,
            provider: cred?.provider ?? null,
            projectId: d.projectId,
            workspaceId: d.workspaceId,
            runId: d.runId,
            stageId: stage.id,
            ...(d.workerId !== undefined ? { workerId: d.workerId } : {}),
            reason,
          }),
        });
        return new Error(`credential "${ref.id}" could not be resolved`);
      };

      if (cred === null) throw await auditFail("not_found");

      // Worker trust: a credential restricted to certain worker labels can
      // only be resolved on a worker advertising at least one of them. Fail closed
      // — an untrusted (or label-less) worker never receives the value.
      const allowed = cred.allowedWorkerLabels;
      if (allowed !== null && allowed.length > 0 && !allowed.some((l) => d.workerLabels.includes(l))) {
        throw await auditFail("worker_not_trusted");
      }

      // Resolve the canonical plaintext from the credential's provider (builtin
      // store, env/file reference, or an external system). Errors carry only a
      // stable reason code — never the value or a provider token.
      let value: string;
      try {
        value = await d.providers.resolve(cred, {
          signal: ctx.signal,
          ...(d.secretKey !== undefined ? { secretKey: d.secretKey } : {}),
          env: d.providerEnv,
          ...(d.providerTimeoutMs !== undefined ? { timeoutMs: d.providerTimeoutMs } : {}),
        });
      } catch (e) {
        throw await auditFail(e instanceof CredentialProviderError ? e.reason : "provider_error");
      }

      // Bind the decrypted value per the requested binding. Multi-field types
      // (usernamePassword, sshPrivateKey) store JSON; single-value types store a
      // raw string. A shape mismatch fails closed.
      const b = ref.binding;
      if (b.kind === "env") {
        env[b.name] = value;
        values.push(value);
      } else if (b.kind === "file") {
        files.push({ pathVar: b.pathVar, contents: value });
        values.push(value);
      } else if (b.kind === "usernamePassword") {
        const f = parseCredentialFields(value);
        if (typeof f["username"] !== "string" || typeof f["password"] !== "string") throw await auditFail("type_mismatch");
        env[b.userEnv] = f["username"];
        env[b.passEnv] = f["password"];
        values.push(f["username"], f["password"]);
      } else if (b.kind === "sshKey") {
        const f = parseCredentialFields(value);
        if (typeof f["privateKey"] !== "string") throw await auditFail("type_mismatch");
        files.push({ pathVar: b.pathVar, contents: f["privateKey"] });
        values.push(f["privateKey"]);
        if (b.passphraseEnv !== undefined && typeof f["passphrase"] === "string" && f["passphrase"] !== "") {
          env[b.passphraseEnv] = f["passphrase"];
          values.push(f["passphrase"]);
        }
      }
      await d.store.touchCredentialUse(cred.id, Date.now());
      await d.store.appendAudit({
        at: Date.now(),
        actor: d.actor,
        action: "credential.use",
        target: cred.id,
        workspaceId: d.workspaceId,
        details: JSON.stringify({
          credentialId: cred.id,
          name: cred.name,
          type: cred.type,
          scope: scopeLabel(cred),
          provider: cred.provider,
          projectId: d.projectId,
          workspaceId: d.workspaceId,
          runId: d.runId,
          stageId: stage.id,
          ...(d.workerId !== undefined ? { workerId: d.workerId } : {}),
        }),
      });
    }
    return { env, values, ...(files.length > 0 ? { files } : {}) };
  };
}

/** Parse a stored multi-field credential value (JSON) into a flat record. */
function parseCredentialFields(plaintext: string): Record<string, unknown> {
  try {
    const o: unknown = JSON.parse(plaintext);
    return o !== null && typeof o === "object" ? (o as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// Lockfile → install command. A committed lockfile is what opts a repo into the auto-install.
const LOCKFILE_INSTALL: Array<[file: string, cmd: string]> = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["package-lock.json", "npm ci"],
];

/** Auto-detected install for a checkout when the project doesn't set `setup`. Only a committed
 * lockfile opts a repo in — a lockfile-less repo installs nothing (its `@flowwright/*` imports are
 * supplied by the runtime's resolve hook at load time, not from an install). */
export async function detectInstall(workdir: string): Promise<string> {
  for (const [file, cmd] of LOCKFILE_INSTALL) {
    try { await access(join(workdir, file)); return cmd; } catch { /* next */ }
  }
  return "";
}

interface CheckoutSpec {
  repo: string;
  branch: string | null;
  dest: string;
  /** Immutable event SHA to check out; when set, overrides the branch tip. */
  sha?: string;
  /** Short-lived auth token, injected via an ephemeral header — never persisted. */
  token?: string;
  username?: string;
}

/** Run a git subcommand, masking output through `redact` (so a token can never
 * leak into an error). When `token` is set it is passed via `-c http.extraHeader`
 * so it lives only in the process args for this one command — not in the URL,
 * the reflog, or `.git/config`. */
function git(args: string[], cwd: string | undefined, token: string | undefined, username: string | undefined, signal: AbortSignal | undefined, redact: (t: string) => string, proxyEnv: Record<string, string> | undefined): Promise<void> {
  const authArgs = token !== undefined ? ["-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`${username ?? "x-access-token"}:${token}`).toString("base64")}`] : [];
  // Proxy vars go into this child's env only (never the daemon's global env).
  const env = proxyEnv !== undefined && Object.keys(proxyEnv).length > 0 ? { ...process.env, ...proxyEnv } : undefined;
  return new Promise((resolve, reject) => {
    execFile("git", [...authArgs, ...args], { ...(cwd !== undefined ? { cwd } : {}), ...(signal !== undefined ? { signal } : {}), ...(env !== undefined ? { env } : {}) }, (err, _out, stderr) =>
      err ? reject(signal?.aborted ? abortError() : new Error(redact(`git ${args[0]} failed: ${stderr.trim() || err.message}`))) : resolve(),
    );
  });
}

/** Clone a project's source. With a `sha`  checks out the immutable event
 * commit (`init` + shallow `fetch <sha>` + `checkout`); otherwise a shallow clone
 * of the branch tip. `redact` masks a checkout token out of any error.
 * `proxyEnv` is applied only to the network operations (clone/fetch). */
async function gitCheckout(spec: CheckoutSpec, signal: AbortSignal | undefined, redact: (t: string) => string, proxyEnv: Record<string, string> | undefined): Promise<void> {
  const { repo, branch, dest, sha, token, username } = spec;
  if (sha !== undefined) {
    // Fetch exactly the event commit, then check it out — never a mutable branch tip.
    await git(["init", "--quiet", dest], undefined, undefined, undefined, signal, redact, undefined);
    await git(["remote", "add", "origin", repo], dest, undefined, undefined, signal, redact, undefined);
    await git(["fetch", "--depth", "1", "origin", sha], dest, token, username, signal, redact, proxyEnv);
    await git(["checkout", "--quiet", "FETCH_HEAD"], dest, undefined, undefined, signal, redact, undefined);
    return;
  }
  await git(["clone", "--depth", "1", ...(branch !== null ? ["--branch", branch] : []), repo, dest], undefined, token, username, signal, redact, proxyEnv);
}

function shell(command: string, cwd: string, env?: Record<string, string>, signal?: AbortSignal, redact?: (t: string) => string): Promise<void> {
  const mask = redact ?? ((t: string) => t);
  return new Promise((resolve, reject) => {
    exec(command, { cwd, env: env ?? process.env, maxBuffer: 32 * 1024 * 1024, ...(signal !== undefined ? { signal } : {}) }, (err, _out, stderr) =>
      err ? reject(signal?.aborted ? abortError() : new Error(mask(`setup failed: ${stderr.trim() || err.message}`))) : resolve(),
    );
  });
}

function abortError(): Error {
  const error = new Error("project execution cancelled");
  error.name = "AbortError";
  return error;
}

function defaultGenId(): string {
  return newId("srv", 5);
}
