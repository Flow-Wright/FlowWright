/**
 * Pipeline & stage authoring surface, plus the recording dry-run that lowers a
 * definition into the execution-plan IR.
 *
 * pipeline.ts ──buildExecutionPlan──>  ExecutionPlan (IR) ──validate──>  ✓
 *
 * Stages are opaque closures; `buildExecutionPlan` runs each body once in record
 * mode (see./recorder.ts) to capture its steps/produces/cacheKeys, merges in the
 * declarative metadata (`needs`/`when`/`produces`), and assigns stable ids.
 */
import { IR_VERSION } from "./ir.js";
import type { ExecutionPlan, IRCredentialRef, IRService, IRStage, IRStep, WhenDescriptor } from "./ir.js";
import { clearActiveRecorder, setActiveRecorder, type StageRecorder, type StepRecord } from "./recorder.js";
import { recordContext, type FlowContext } from "./context.js";
import { validateExecutionPlan, type ValidateOptions, type ValidationResult } from "./validate.js";

/** A stage body. Receives the execution context; may be sync or async. */
export type StageRun = (ctx: FlowContext) => void | Promise<void>;

/** Credential types a stage can bind. */
export type StageCredentialType = "secretText" | "secretFile" | "usernamePassword" | "sshPrivateKey";

/**
 * A credential a stage declares it needs. Either a bare credential name/id
 * (resolved as a `secretText` bound to a derived env var) or an explicit typed
 * binding:
 * - `secretText` → `env` holds the value.
 * - `secretFile` → `env` holds the path to a temp file with the contents.
 * - `sshPrivateKey` → `env` holds the path to a temp key file; `passphraseEnv` the passphrase.
 * - `usernamePassword` → `usernameEnv`/`passwordEnv` hold the two parts.
 */
export type StageCredential = string | StageCredentialBinding;

export interface StageCredentialBinding {
  /** Stable credential id, or a credential name resolved within project scope. */
  readonly id: string;
  /** Expected credential type. Defaults to `"secretText"`. */
  readonly as?: StageCredentialType;
  /** Primary env var: the value (`secretText`) or the temp-file path (`secretFile`/`sshPrivateKey`). Defaults to an env name derived from `id`. */
  readonly env?: string;
  /** `usernamePassword`: env var for the username. Defaults to `${BASE}_USERNAME`. */
  readonly usernameEnv?: string;
  /** `usernamePassword`: env var for the password. Defaults to `${BASE}_PASSWORD`. */
  readonly passwordEnv?: string;
  /** `sshPrivateKey`: env var for the key passphrase, if any. */
  readonly passphraseEnv?: string;
}

/** Options form of {@link stage}. */
export interface StageOptions {
  /** Explicit stage id; defaults to a slug of the name. */
  readonly id?: string;
  /** Stage ids this stage depends on (the DAG edges). */
  readonly needs?: string[];
  /** Run this stage's steps inside the given container image. */
  readonly container?: string;
  /** Service (sidecar) containers running alongside this stage's steps —
   * e.g. `{ name: "db", image: "postgres:16" }`; steps reach it at `db`. */
  readonly services?: IRService[];
  readonly when?: WhenDescriptor;
  readonly timeout?: string | null;
  readonly continueOnError?: boolean;
  readonly retries?: number;
  /** Declared output paths (merged with any `artifact.upload` calls). */
  readonly produces?: string[];
  /** Credentials this stage needs; resolved just-in-time, injected into this stage only. */
  readonly credentials?: StageCredential[];
  readonly run: StageRun;
}

/** A normalized stage definition. */
export interface StageDefinition {
  readonly name: string;
  readonly id?: string;
  readonly needs: readonly string[];
  readonly container?: string;
  readonly services?: readonly IRService[];
  readonly when: WhenDescriptor;
  readonly timeout: string | null;
  readonly continueOnError: boolean;
  readonly retries: number;
  readonly produces: readonly string[];
  /** Normalized credential references (env binding hints only — never values). */
  readonly credentials: readonly IRCredentialRef[];
  readonly run: StageRun;
}

/**
 * Lifecycle handlers run after the DAG completes, regardless of outcome. `always`
 * runs on every outcome; `success`/`failure` run only on that outcome. Each is an
 * ordinary stage body — call `sh`/`cleanWs`/etc. inside it.
 */
export interface PipelinePost {
  readonly always?: StageRun;
  readonly success?: StageRun;
  readonly failure?: StageRun;
}

export interface PipelineConfig {
  readonly name: string;
  readonly stages: StageDefinition[];
  readonly post?: PipelinePost;
  /**
   * Maximum stages to run concurrently over the `needs` DAG. Opt-in: unset (or 1)
   * runs strictly sequentially, preserving "absence of `needs` ⇒ array order". A
   * value > 1 parallelizes independent stages — ordering must then come from
   * `needs`. The CLI `-j/--concurrency` flag overrides this per run.
   */
  readonly concurrency?: number;
}

export interface PipelineDefinition {
  readonly name: string;
  readonly stages: readonly StageDefinition[];
  readonly post?: PipelinePost;
  readonly concurrency?: number;
}

/** Define a stage from a body, or from an options object. */
export function stage(name: string, runOrOptions: StageRun | StageOptions): StageDefinition {
  const o: StageOptions = typeof runOrOptions === "function" ? { run: runOrOptions } : runOrOptions;
  return {
    name,
    ...(o.id !== undefined ? { id: o.id } : {}),
    ...(o.container !== undefined ? { container: o.container } : {}),
    ...(o.services !== undefined && o.services.length > 0 ? { services: o.services } : {}),
    needs: o.needs ?? [],
    when: o.when ?? { kind: "always" },
    timeout: o.timeout ?? null,
    continueOnError: o.continueOnError ?? false,
    retries: o.retries ?? 0,
    produces: o.produces ?? [],
    credentials: normalizeCredentials(o.credentials ?? []),
    run: o.run,
  };
}

/**
 * Namespace a set of stages under `prefix-` so composed shared libraries don't
 * collide on stage ids. Rewrites `needs` edges that point *within* the group to
 * the prefixed id; references to stages outside the group are left untouched.
 *
 *   pipeline({ stages: [...group("ci", nodeStages()), ...group("cd", deployStages())] })
 *
 * Only stage ids and `needs` are namespaced — `produces` (artifacts) and
 * `cacheKeys` share their own name spaces and may be shared across libraries.
 */
export function group(prefix: string, stages: readonly StageDefinition[]): StageDefinition[] {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(prefix)) throw new Error(`invalid group prefix: ${prefix}`);
  const base = new Map(stages.map((s) => [s, s.id ?? slug(s.name)] as const));
  const inGroup = new Set(base.values());
  return stages.map((s) => ({
    ...s,
    id: `${prefix}-${base.get(s)!}`,
    needs: s.needs.map((n) => (inGroup.has(n) ? `${prefix}-${n}` : n)),
  }));
}

/**
 * A set of stages meant to run concurrently once shared upstream `needs` are
 * satisfied. Members must be mutually independent — none may `needs` another
 * member. `opts.needs` is prepended to every member (the shared upstream). Pass
 * `opts.join` to append a no-op barrier stage that `needs` every member, so a
 * downstream stage can depend on the whole group by that single id.
 *
 * Concurrency itself is opt-in at the pipeline level: members only actually
 * overlap when the pipeline (or `-j`) sets `concurrency > 1`.
 *
 *   pipeline({ concurrency: 3, stages: [
 *     stage("build", …),
 *     ...parallel([stage("web", …), stage("api", …)], { needs: ["build"], join: "checks" }),
 *     stage("deploy", { needs: ["checks"], run: … }),
 *   ]})
 */
export function parallel(members: StageDefinition[], opts: { needs?: readonly string[]; join?: string } = {}): StageDefinition[] {
  const idOf = (s: StageDefinition): string => s.id ?? slug(s.name);
  const memberIds = members.map(idOf);
  const memberIdSet = new Set(memberIds);
  for (const s of members) {
    const dep = s.needs.find((n) => memberIdSet.has(n));
    if (dep !== undefined) throw new Error(`parallel members must be independent: "${idOf(s)}" needs sibling "${dep}"`);
  }
  const shared = opts.needs ?? [];
  const withNeeds = members.map((s) => ({ ...s, needs: [...shared, ...s.needs] }));
  if (opts.join === undefined) return withNeeds;
  // A barrier the group joins into: zero steps, depends on every member.
  return [...withNeeds, stage(opts.join, { needs: memberIds, run: async () => {} })];
}

/**
 * Lower the authoring form (`"npm-token"` or a typed `{ id, as?, … }`) to the IR
 * reference shape. A bare string `"npm-token"` becomes a `secretText` bound to
 * the env var `NPM_TOKEN`. Carries hints only — values are resolved at run time.
 */
function normalizeCredentials(creds: readonly StageCredential[]): IRCredentialRef[] {
  return creds.map((c) => {
    const spec = typeof c === "string" ? { id: c } : c;
    const type: StageCredentialType = spec.as ?? "secretText";
    const base = envNameFor(spec.id);
    switch (type) {
      case "secretFile":
        return { id: spec.id, type, binding: { kind: "file", pathVar: spec.env ?? base } };
      case "sshPrivateKey":
        return {
          id: spec.id,
          type,
          binding: { kind: "sshKey", pathVar: spec.env ?? base, ...(spec.passphraseEnv !== undefined ? { passphraseEnv: spec.passphraseEnv } : {}) },
        };
      case "usernamePassword":
        return {
          id: spec.id,
          type,
          binding: { kind: "usernamePassword", userEnv: spec.usernameEnv ?? `${base}_USERNAME`, passEnv: spec.passwordEnv ?? `${base}_PASSWORD` },
        };
      case "secretText":
      default:
        return { id: spec.id, type: "secretText", binding: { kind: "env", name: spec.env ?? base } };
    }
  });
}

/** Derive a conventional env-var name from a credential id (uppercase, non-alnum → `_`). */
function envNameFor(id: string): string {
  const name = id
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return /^[A-Za-z_]/.test(name) ? name : `_${name}`;
}

/**
 * Shared key (global symbol registry, so it's identical across module instances)
 * under which a definition carries its own module's {@link buildExecutionPlan}.
 * The loader uses it to record with the exact `@flowwright/core` instance the
 * stage bodies' `sh`/`cache`/`artifact` come from — avoiding realm mismatches
 * when the package is reached through a symlink.
 */
export const BUILD_PLAN = Symbol.for("flowwright.buildExecutionPlan");

/** Define a pipeline. */
export function pipeline(config: PipelineConfig): PipelineDefinition {
  const def: PipelineDefinition = {
    name: config.name,
    stages: config.stages,
    ...(config.post !== undefined ? { post: config.post } : {}),
    ...(config.concurrency !== undefined ? { concurrency: config.concurrency } : {}),
  };
  Object.defineProperty(def, BUILD_PLAN, { value: buildExecutionPlan, enumerable: false, configurable: true });
  return def;
}

/**
 * Run the recording dry-run and lower the pipeline into an {@link ExecutionPlan}.
 * Pure with respect to the filesystem — `sh`/`artifact`/`cache` only record. A
 * stage body that throws fails the build: a half-recorded stage would run some
 * of its steps and report success, which is worse than not running at all.
 */
export async function buildExecutionPlan(def: PipelineDefinition): Promise<ExecutionPlan> {
  const ids = assignStageIds(def.stages);
  const stages: IRStage[] = [];
  for (let i = 0; i < def.stages.length; i++) {
    stages.push(await recordStage(def.stages[i]!, ids[i]!));
  }

  const post = def.post !== undefined ? await recordPost(def.post) : undefined;

  return { version: IR_VERSION, name: def.name, stages, ...(post !== undefined ? { post } : {}), ...(def.concurrency !== undefined ? { concurrency: def.concurrency } : {}) };
}

/** Run one stage body in record mode and lower it into an {@link IRStage}. */
async function recordStage(sdef: StageDefinition, id: string): Promise<IRStage> {
  const recorder: StageRecorder = { steps: [], produces: [], cacheKeys: [], stashes: [] };

  setActiveRecorder(recorder);
  try {
    await sdef.run(recordContext());
  } catch (e) {
    // Name the stage: the raw stack points into pipeline.ts but never says which
    // body it was. Embed the stack rather than using `cause` — the loader child
    // prints `e.stack`, and Node's stack does not include a cause chain.
    const detail = e instanceof Error ? (e.stack ?? e.message) : String(e);
    throw new Error(`stage "${sdef.name}" (${id}) threw while recording the plan:\n${detail}`);
  } finally {
    // Still required on the throwing path: buildExecutionPlan also runs in-process
    // (server, tests), where a leaked recorder would capture a later stage's steps.
    clearActiveRecorder();
  }

  const steps: IRStep[] = recorder.steps.map((s, j) => toIRStep(s, `${id}:${j}`));
  return {
    id,
    name: sdef.name,
    needs: sdef.needs,
    ...(sdef.container !== undefined ? { container: sdef.container } : {}),
    ...(sdef.services !== undefined ? { services: sdef.services } : {}),
    ...(sdef.credentials.length > 0 ? { credentials: sdef.credentials } : {}),
    when: sdef.when,
    timeout: sdef.timeout,
    continueOnError: sdef.continueOnError,
    retries: sdef.retries,
    steps,
    produces: unique([...sdef.produces, ...recorder.produces]),
    cacheKeys: recorder.cacheKeys,
    ...(recorder.stashes.length > 0 ? { stashes: recorder.stashes } : {}),
    dynamic: false,
  };
}

/**
 * Record the post handlers into synthetic stages (`post-always` / `post-success`
 * / `post-failure`). They are NOT part of the `needs` graph — the runtime runs
 * them after the DAG completes based on the final status.
 */
async function recordPost(post: PipelinePost): Promise<ExecutionPlan["post"] | undefined> {
  const out: { always?: IRStage; success?: IRStage; failure?: IRStage } = {};
  for (const phase of ["always", "success", "failure"] as const) {
    const run = post[phase];
    if (run === undefined) continue;
    out[phase] = await recordStage(stage(`post-${phase}`, run), `post-${phase}`);
  }
  return out.always !== undefined || out.success !== undefined || out.failure !== undefined ? out : undefined;
}

/**
 * Build the plan and validate it against the IR contract. The most common
 * failures here are user-authored: `needs` referencing a missing stage, a cycle,
 * or a bad explicit id.
 */
export async function compilePipeline(def: PipelineDefinition, opts?: ValidateOptions): Promise<ValidationResult> {
  return validateExecutionPlan(await buildExecutionPlan(def), opts);
}

// --- internals -------------------------------------------------------------

function toIRStep(s: StepRecord, id: string): IRStep {
  return { id, ...s };
}

function assignStageIds(stages: readonly StageDefinition[]): string[] {
  const used = new Set<string>();
  return stages.map((s) => {
    const base = s.id ?? slug(s.name);
    let id = base;
    let n = 2;
    while (used.has(id)) id = `${base}-${n++}`;
    used.add(id);
    return id;
  });
}

function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.length > 0 ? s : "stage";
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
