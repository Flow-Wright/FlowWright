/**
 * Execution-plan IR — the serializable contract between a `pipeline.ts`
 * definition and any executor.
 *
 * These types are the normative TypeScript reference for execution plans.
 * Closures *build* this IR (via the recording dry-run); the executor
 * *runs* it — closures never cross this boundary.
 *
 * Invariants worth restating (enforced here in the type system where possible,
 * and by the runtime validator otherwise):
 *  - The IR is JSON-serializable: no functions, class instances, or live handles.
 *  - `version` gates compatibility; runtimes reject a plan newer than they support.
 *  - `needs` forms a real, acyclic DAG; array order is only the default.
 *  - A step is exactly one of exec (no shell) or shell (raw string) — modeled as
 *    a discriminated union so illegal states are unrepresentable.
 *  - Secrets are never serialized into the IR.
 */

/**
 * Current IR contract version. Bump only on a breaking change (removed/renamed
 * field or changed semantics); additive optional fields do not bump it.
 *
 * v2 added a third step kind ({@link IRWriteStep}) — a contract change, since a
 * v1-only runtime cannot execute a write step, so it must refuse a v2 plan.
 */
export const IR_VERSION = 2 as const;

/** The supported IR version literal. */
export type IRVersion = typeof IR_VERSION;

/**
 * A human-readable duration string, e.g. `"10m"`, `"30s"`, `"500ms"`.
 * Kept as a string in the IR; parsing/validation is the runtime's concern.
 */
export type DurationString = string;

/**
 * A stage condition. Declarative variants (`always`/`branch`/`tag`) are fully
 * explainable by `flow explain`; `dynamic` is an opaque closure evaluated at run
 * time and is reported as "evaluated at run time".
 * `onBranch` / `onTag` helpers compile to the declarative variants.
 */
export type WhenDescriptor =
  | { readonly kind: "always" }
  | { readonly kind: "branch"; readonly equals: string }
  | { readonly kind: "tag"; readonly matches: string }
  | { readonly kind: "dynamic"; readonly source?: string };

/** The discriminant tags of {@link WhenDescriptor}. */
export type WhenKind = WhenDescriptor["kind"];

/**
 * A cache operation recorded from `cache.restore` / `cache.save`. `key` preserves
 * the template as written (for `explain` readability); `resolvedKey` is the
 * content-addressed key computed during the recording pass, or `null` when it
 * depends on a runtime value.
 */
export interface IRCacheKey {
  readonly op: "restore" | "save";
  readonly path: string;
  /** Template as authored, e.g. `node-${hashFiles('pnpm-lock.yaml')}`. */
  readonly key: string;
  readonly resolvedKey: string | null;
}

/**
 * A stash operation recorded from `stash` / `unstash`. Like {@link IRCacheKey} it
 * is a stage-boundary op: `unstash` (restore) runs before the stage's steps,
 * `stash` (save) after they succeed. Unlike cache, a stash is run-scoped and
 * ephemeral — deleted when the run ends — for passing files between stages.
 */
export interface IRStash {
  readonly op: "stash" | "unstash";
  /** Stash name, unique within the run. */
  readonly name: string;
  /** Glob patterns to include (stash only). Absent/empty ⇒ everything under cwd. */
  readonly includes?: readonly string[];
  /** Glob patterns to exclude (stash only). */
  readonly excludes?: readonly string[];
}

/** Fields common to every recorded step. */
interface IRStepBase {
  /** Stable id, formatted `"<stageId>:<index>"`. */
  readonly id: string;
  readonly cwd: string;
  /** Step-scoped, non-secret env overrides. Secret values are never inlined. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeout: DurationString | null;
}

/**
 * A step run without a shell (the safe default): `argv` is passed directly to
 * the executor. Produced by the tagged-template ``sh`…` `` and array `sh([…])`
 * forms.
 */
export interface IRExecStep extends IRStepBase {
  readonly shell: false;
  readonly cmd: readonly string[];
  readonly raw: null;
}

/**
 * A step run through a shell (`shell: true`): the opt-in escape hatch produced by
 * `sh.raw("…")` or a plain dynamic-string `sh(cmd)`. Carries injection and
 * cross-platform quoting risk.
 */
export interface IRShellStep extends IRStepBase {
  readonly shell: true;
  readonly cmd: null;
  readonly raw: string;
}

/**
 * A step that writes a literal file into the workspace (from `file.write`). No
 * process is spawned; the executor materializes the bytes directly, so content
 * never passes through a shell (no quoting/injection concern). Distinguished from
 * {@link IRExecStep} by `cmd: null` (an exec step always has a `cmd` array).
 */
export interface IRWriteStep extends IRStepBase {
  readonly shell: false;
  readonly cmd: null;
  readonly raw: null;
  readonly write: {
    /** Destination path, resolved under the step's `cwd`; must stay inside it. */
    readonly path: string;
    /** File contents, written verbatim as UTF-8. */
    readonly content: string;
    /** File mode (e.g. `0o755`). Defaults to the platform default. */
    readonly mode?: number;
  };
}

/**
 * One recorded step. Exactly one of {@link IRExecStep} (no shell), {@link
 * IRShellStep} (raw shell), or {@link IRWriteStep} (materialize a file).
 */
export type IRStep = IRExecStep | IRShellStep | IRWriteStep;

/**
 * How a resolved credential is bound into a stage's execution environment.
 *
 *  - `env` — a single env var holds the value (secretText).
 *  - `file` — the value is written to a temp file (mode 0600); `pathVar` holds its path.
 *  - `usernamePassword` — two env vars hold the username and password.
 *  - `sshKey` — the private key is written to a temp file; `pathVar` holds its
 *    path, and `passphraseEnv` (if set) holds the passphrase.
 *
 * Binding hints only — never values, file contents, or resolved paths. Adding a
 * kind here does not bump {@link IR_VERSION} (this union grows additively).
 */
export type IRCredentialBinding =
  | { readonly kind: "env"; readonly name: string }
  | { readonly kind: "file"; readonly pathVar: string }
  | { readonly kind: "usernamePassword"; readonly userEnv: string; readonly passEnv: string }
  | { readonly kind: "sshKey"; readonly pathVar: string; readonly passphraseEnv?: string };

/**
 * A reference to a credential a stage needs. The plan carries **references and
 * binding hints only** — never values, encrypted blobs, provider tokens, file
 * contents, or resolved paths. The runtime resolves the value just-in-time,
 * immediately before the declaring stage runs, and injects it per the binding.
 */
export interface IRCredentialRef {
  /** Stable credential id, or a credential name resolved within project scope. */
  readonly id: string;
  /** Expected credential type — a hint; re-checked at resolve time. */
  readonly type: string;
  /** How the resolved value is bound into the stage's environment. */
  readonly binding: IRCredentialBinding;
}

/**
 * A service (sidecar) container that runs alongside a stage's steps — e.g. a
 * database the tests talk to. Started before the stage's steps and torn down
 * after them, on a stage-scoped network where `name` is the service's hostname.
 * Additive, optional — plans without services are unchanged (no version bump).
 */
export interface IRService {
  /** Unique within the stage; matches `^[a-z0-9][a-z0-9-]*$`. Doubles as the
   * network alias, so steps reach the service at `http://<name>`. */
  readonly name: string;
  /** Container image to run. */
  readonly image: string;
  /** Non-secret env for the service container. */
  readonly env?: Readonly<Record<string, string>>;
  /** Arguments passed to the image's entrypoint. */
  readonly args?: readonly string[];
}

/**
 * A stage in the plan: declarative metadata plus the steps recorded from its
 * body. Ordering and parallel/matrix scheduling derive from {@link IRStage.needs}.
 */
export interface IRStage {
  /** Stable, unique within the plan; matches `^[a-z0-9][a-z0-9-]*$`. */
  readonly id: string;
  readonly name: string;
  /** Stage ids this stage depends on. `[]` = no deps. Must be acyclic. */
  readonly needs: readonly string[];
  /** Container image to run this stage's steps in (Docker executor). Absent = host. */
  readonly container?: string;
  /** Service (sidecar) containers running for the duration of this stage's
   * steps. Absent when the stage declares none (keeps plans byte-stable). */
  readonly services?: readonly IRService[];
  /**
   * Credentials this stage declares. Resolved just-in-time and injected only
   * into this stage's environment. References only — never values. Absent when
   * the stage declares none (keeps credential-free plans byte-stable).
   */
  readonly credentials?: readonly IRCredentialRef[];
  readonly when: WhenDescriptor;
  readonly timeout: DurationString | null;
  readonly continueOnError: boolean;
  readonly retries: number;
  readonly steps: readonly IRStep[];
  /** Declared artifact paths. */
  readonly produces: readonly string[];
  readonly cacheKeys: readonly IRCacheKey[];
  /** Stash/unstash ops. Absent when the stage declares none (byte-stability). */
  readonly stashes?: readonly IRStash[];
  /**
   * Always `false` — a stage body that throws now fails the build rather than
   * recording a partial stage. Retained for plan-contract compatibility so
   * already-stored plans still validate.
   */
  readonly dynamic: boolean;
}

/**
 * The top-level execution plan: the versioned, serializable unit that crosses the
 * definition→execution boundary.
 */
export interface ExecutionPlan {
  readonly version: IRVersion;
  readonly name: string;
  readonly stages: readonly IRStage[];
  /**
   * Max stages to run concurrently over the `needs` DAG. Additive, optional; absent
   * or 1 = strictly sequential (readers that ignore it stay correct). A value > 1
   * parallelizes independent stages — ordering then comes from `needs`. An executor
   * option may override it (e.g. the CLI `-j` flag).
   */
  readonly concurrency?: number;
  /**
   * Lifecycle handlers run after the DAG completes, regardless of the graph.
   * Each is a synthetic {@link IRStage} (its `needs` is always `[]`) reusing the
   * stage machinery — NOT part of the `needs` graph. `always` runs on every
   * outcome; `success`/`failure` run only on that outcome. Absent when the
   * pipeline declares no post handlers.
   */
  readonly post?: {
    readonly always?: IRStage;
    readonly success?: IRStage;
    readonly failure?: IRStage;
  };
}

// --- Narrowing helpers (pure, no validation) -------------------------------

/** Narrow an {@link IRStep} to the no-shell exec variant (has a `cmd` array). */
export function isExecStep(step: IRStep): step is IRExecStep {
  return step.shell === false && step.cmd !== null;
}

/** Narrow an {@link IRStep} to the raw-shell variant. */
export function isShellStep(step: IRStep): step is IRShellStep {
  return step.shell === true;
}

/** Narrow an {@link IRStep} to the file-write variant (`shell:false`, `cmd:null`). */
export function isWriteStep(step: IRStep): step is IRWriteStep {
  return step.shell === false && step.cmd === null;
}

/**
 * Does this stage need a container runtime (Docker/Kubernetes) to execute?
 * True for a container stage or one declaring services — the single predicate
 * behind capability routing and the CLI's Docker fallback.
 */
export function stageNeedsContainerRuntime(stage: IRStage): boolean {
  return stage.container !== undefined || (stage.services !== undefined && stage.services.length > 0);
}
