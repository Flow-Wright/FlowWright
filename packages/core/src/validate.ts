/**
 * Execution-plan IR validator.
 *
 * Validates an untrusted value (e.g. parsed JSON) against the IR contract: both
 * the schema shape and the semantic rules:
 *  - `version` is supported (not newer than this build).
 *  - stage `id`s are unique and match `^[a-z0-9][a-z0-9-]*$`.
 *  - every `needs` entry references an existing stage id; the graph is acyclic.
 *  - step ids are unique within a stage; `shell`/`cmd`/`raw` are consistent.
 *  - `when` matches the tagged-union variants; cache ops are `restore`/`save`.
 *
 * On success it returns the input narrowed to {@link ExecutionPlan}; on failure a
 * list of {@link ValidationError}s with precise paths. It never throws.
 */
import { IR_VERSION, type ExecutionPlan } from "./ir.js";
import { isUnitlessDuration, parseDuration } from "./duration.js";

/** A single validation failure, located by a JSON-ish path. */
export interface ValidationError {
  /** e.g. `"stages[2].needs[0]"`, `"version"`, `"stages[1].steps[0].cmd"`. */
  readonly path: string;
  readonly code: ValidationCode;
  readonly message: string;
}

/** Machine-readable failure categories. */
export type ValidationCode =
  | "not_object"
  | "unknown_field"
  | "missing_field"
  | "wrong_type"
  | "bad_version"
  | "unsupported_version"
  | "bad_concurrency"
  | "empty_name"
  | "bad_stage_id"
  | "duplicate_stage_id"
  | "negative_retries"
  | "bad_duration"
  | "unknown_need"
  | "self_need"
  | "cycle"
  | "duplicate_step_id"
  | "step_inconsistent"
  | "bad_when"
  | "bad_cache_op"
  | "bad_stash_op"
  | "bad_post"
  | "bad_service"
  | "duplicate_service_name"
  | "bad_credentials"
  | "duplicate_credential_id"
  | "duplicate_credential_env"
  | "unsupported_credentials";

/** Result of {@link validateExecutionPlan}: a discriminated union. */
export type ValidationResult =
  | { readonly ok: true; readonly plan: ExecutionPlan }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

export interface ValidateOptions {
  /** Highest IR version this caller accepts. Defaults to {@link IR_VERSION}. */
  readonly maxVersion?: number;
  /**
   * Whether the caller's runtime can resolve & inject stage `credentials`.
   * Defaults to `true`. A runtime that cannot inject credentials sets this to
   * `false`, and any plan declaring credentials is rejected (fail-closed) — the
   * IR field is additive, but requiring it on an unsupporting runtime is not.
   */
  readonly supportsCredentials?: boolean;
}

const STAGE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const PLAN_KEYS = new Set(["version", "name", "stages", "post", "concurrency"]);
const POST_KEYS = new Set(["always", "success", "failure"]);
const STAGE_KEYS = new Set([
  "id",
  "name",
  "needs",
  "container",
  "services",
  "credentials",
  "when",
  "timeout",
  "continueOnError",
  "retries",
  "steps",
  "produces",
  "cacheKeys",
  "stashes",
  "dynamic",
]);
const STEP_KEYS = new Set(["id", "cmd", "shell", "raw", "write", "cwd", "env", "timeout"]);
const WRITE_KEYS = new Set(["path", "content", "mode"]);
const CACHE_KEYS = new Set(["op", "path", "key", "resolvedKey"]);
const STASH_KEYS = new Set(["op", "name", "includes", "excludes"]);
const SERVICE_KEYS = new Set(["name", "image", "env", "args"]);
const CREDENTIAL_KEYS = new Set(["id", "type", "binding"]);
const CREDENTIAL_BINDING_KEYS: Record<string, ReadonlySet<string>> = {
  env: new Set(["kind", "name"]),
  file: new Set(["kind", "pathVar"]),
  usernamePassword: new Set(["kind", "userEnv", "passEnv"]),
  sshKey: new Set(["kind", "pathVar", "passphraseEnv"]),
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/**
 * Validate an unknown value as an {@link ExecutionPlan}. Pure and total — returns
 * a result rather than throwing.
 */
export function validateExecutionPlan(
  input: unknown,
  opts: ValidateOptions = {},
): ValidationResult {
  const errors: ValidationError[] = [];
  const err = (path: string, code: ValidationCode, message: string): void => {
    errors.push({ path, code, message });
  };
  const maxVersion = opts.maxVersion ?? IR_VERSION;
  const supportsCredentials = opts.supportsCredentials ?? true;

  if (!isRecord(input)) {
    return { ok: false, errors: [{ path: "", code: "not_object", message: "plan must be an object" }] };
  }

  checkUnknownKeys(input, PLAN_KEYS, "", err);

  // version
  if (!("version" in input)) {
    err("version", "missing_field", "version is required");
  } else if (typeof input["version"] !== "number" || !Number.isInteger(input["version"]) || input["version"] < 1) {
    err("version", "bad_version", "version must be a positive integer");
  } else if (input["version"] > maxVersion) {
    err(
      "version",
      "unsupported_version",
      `plan version ${input["version"]} is newer than supported (${maxVersion}) — produced by a newer FlowWright`,
    );
  }

  // name
  if (!("name" in input)) {
    err("name", "missing_field", "name is required");
  } else if (typeof input["name"] !== "string") {
    err("name", "wrong_type", "name must be a string");
  } else if (input["name"].length === 0) {
    err("name", "empty_name", "name must not be empty");
  }

  // stages
  const stagesRaw = input["stages"];
  if (!("stages" in input)) {
    err("stages", "missing_field", "stages is required");
  } else if (!Array.isArray(stagesRaw)) {
    err("stages", "wrong_type", "stages must be an array");
  } else {
    validateStages(stagesRaw, supportsCredentials, err);
  }

  // post (optional lifecycle handlers; out of the needs graph)
  if ("post" in input) validatePost(input["post"], supportsCredentials, err);

  // concurrency (optional, additive; absent ⇒ sequential)
  if ("concurrency" in input) {
    const c = input["concurrency"];
    if (typeof c !== "number" || !Number.isInteger(c) || c < 1) {
      err("concurrency", "bad_concurrency", "concurrency must be a positive integer");
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, plan: input as unknown as ExecutionPlan };
}

function validateStages(
  stages: readonly unknown[],
  supportsCredentials: boolean,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  const seenStageIds = new Set<string>();
  const validIds = new Set<string>();
  // id -> needs (only collected for structurally-valid stages, for cycle check)
  const graph = new Map<string, string[]>();

  stages.forEach((stage, i) => {
    const p = `stages[${i}]`;
    if (!isRecord(stage)) {
      err(p, "not_object", "stage must be an object");
      return;
    }

    // id
    let id: string | undefined;
    if (typeof stage["id"] !== "string") {
      err(`${p}.id`, stage["id"] === undefined ? "missing_field" : "wrong_type", "stage id must be a string");
    } else if (!STAGE_ID_RE.test(stage["id"])) {
      err(`${p}.id`, "bad_stage_id", `stage id "${stage["id"]}" must match ${STAGE_ID_RE}`);
    } else {
      id = stage["id"];
      if (seenStageIds.has(id)) err(`${p}.id`, "duplicate_stage_id", `duplicate stage id "${id}"`);
      else {
        seenStageIds.add(id);
        validIds.add(id);
      }
    }

    // needs (string[]); cross-reference + cycle checks happen after the pass
    const needs = stage["needs"];
    if (!isStringArray(needs)) {
      err(`${p}.needs`, "wrong_type", "needs must be an array of strings");
    } else if (id !== undefined) {
      graph.set(id, needs);
    }

    validateStageFields(stage, p, supportsCredentials, err);
  });

  // cross-stage: needs must reference existing ids, and must not be self-loops
  for (const [from, needs] of graph) {
    needs.forEach((need, n) => {
      const stageIndex = indexOfStageId(stages, from);
      const path = `stages[${stageIndex}].needs[${n}]`;
      if (need === from) err(path, "self_need", `stage "${from}" cannot depend on itself`);
      else if (!validIds.has(need)) err(path, "unknown_need", `needs references unknown stage "${need}"`);
    });
  }

  // acyclic check over the resolved graph
  detectCycles(graph, validIds, err, (id) => `stages[${indexOfStageId(stages, id)}]`);
}

/** Per-stage field checks shared by graph stages and post stages (no cross-stage graph). */
function validateStageFields(
  stage: Record<string, unknown>,
  p: string,
  supportsCredentials: boolean,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  checkUnknownKeys(stage, STAGE_KEYS, p, err);
  requireNonEmptyString(stage["name"], `${p}.name`, "name", err);

  if ("container" in stage && (typeof stage["container"] !== "string" || stage["container"].length === 0)) {
    err(`${p}.container`, "wrong_type", "container must be a non-empty string");
  }

  if ("services" in stage) validateServices(stage["services"], `${p}.services`, err);

  if ("credentials" in stage) validateCredentials(stage["credentials"], `${p}.credentials`, supportsCredentials, err);

  validateWhen(stage["when"], `${p}.when`, err);

  requireDurationOrNull(stage["timeout"], `${p}.timeout`, err);
  requireBoolean(stage["continueOnError"], `${p}.continueOnError`, err);

  const retries = stage["retries"];
  if (typeof retries !== "number" || !Number.isInteger(retries)) {
    err(`${p}.retries`, "wrong_type", "retries must be an integer");
  } else if (retries < 0) {
    err(`${p}.retries`, "negative_retries", "retries must be >= 0");
  }

  validateSteps(stage["steps"], `${p}.steps`, err);

  if (!isStringArray(stage["produces"])) err(`${p}.produces`, "wrong_type", "produces must be an array of strings");

  validateCacheKeys(stage["cacheKeys"], `${p}.cacheKeys`, err);
  if ("stashes" in stage) validateStashes(stage["stashes"], `${p}.stashes`, err);
  requireBoolean(stage["dynamic"], `${p}.dynamic`, err);
}

/**
 * Validate the optional `post` block. Each present handler is a stage whose
 * `needs` must be empty (post is out of the DAG); its id/steps/etc. are checked
 * with the same rules as a graph stage.
 */
function validatePost(
  post: unknown,
  supportsCredentials: boolean,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!isRecord(post)) {
    err("post", "wrong_type", "post must be an object");
    return;
  }
  checkUnknownKeys(post, POST_KEYS, "post", err);
  for (const phase of ["always", "success", "failure"] as const) {
    if (!(phase in post)) continue;
    const stage = post[phase];
    const p = `post.${phase}`;
    if (!isRecord(stage)) {
      err(p, "not_object", "post handler must be a stage object");
      continue;
    }
    if (typeof stage["id"] !== "string") {
      err(`${p}.id`, stage["id"] === undefined ? "missing_field" : "wrong_type", "stage id must be a string");
    } else if (!STAGE_ID_RE.test(stage["id"])) {
      err(`${p}.id`, "bad_stage_id", `stage id "${stage["id"]}" must match ${STAGE_ID_RE}`);
    }
    if (!isStringArray(stage["needs"])) {
      err(`${p}.needs`, "wrong_type", "needs must be an array of strings");
    } else if (stage["needs"].length !== 0) {
      err(`${p}.needs`, "bad_post", "a post handler is out of the DAG — its needs must be empty");
    }
    validateStageFields(stage, p, supportsCredentials, err);
  }
}

function validateStashes(
  stashes: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!Array.isArray(stashes)) {
    err(path, "wrong_type", "stashes must be an array");
    return;
  }
  stashes.forEach((st, k) => {
    const p = `${path}[${k}]`;
    if (!isRecord(st)) {
      err(p, "not_object", "stash must be an object");
      return;
    }
    checkUnknownKeys(st, STASH_KEYS, p, err);
    if (st["op"] !== "stash" && st["op"] !== "unstash") err(`${p}.op`, "bad_stash_op", 'op must be "stash" or "unstash"');
    requireNonEmptyString(st["name"], `${p}.name`, "name", err);
    if ("includes" in st && !isStringArray(st["includes"])) err(`${p}.includes`, "wrong_type", "includes must be an array of strings");
    if ("excludes" in st && !isStringArray(st["excludes"])) err(`${p}.excludes`, "wrong_type", "excludes must be an array of strings");
  });
}

function validateServices(
  services: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!Array.isArray(services)) {
    err(path, "wrong_type", "services must be an array");
    return;
  }
  const seen = new Set<string>();
  services.forEach((svc, k) => {
    const p = `${path}[${k}]`;
    if (!isRecord(svc)) {
      err(p, "not_object", "service must be an object");
      return;
    }
    checkUnknownKeys(svc, SERVICE_KEYS, p, err);
    if (typeof svc["name"] !== "string" || !STAGE_ID_RE.test(svc["name"])) {
      err(`${p}.name`, "bad_service", `service name must match ${STAGE_ID_RE} (it is the service's hostname)`);
    } else if (seen.has(svc["name"])) {
      err(`${p}.name`, "duplicate_service_name", `duplicate service name "${svc["name"]}"`);
    } else {
      seen.add(svc["name"]);
    }
    requireNonEmptyString(svc["image"], `${p}.image`, "image", err);
    if ("env" in svc) {
      const env = svc["env"];
      if (!isRecord(env) || !Object.values(env).every((v) => typeof v === "string")) {
        err(`${p}.env`, "wrong_type", "env must be a string record");
      }
    }
    if ("args" in svc && !isStringArray(svc["args"])) err(`${p}.args`, "wrong_type", "args must be an array of strings");
  });
}

function validateWrite(
  write: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!isRecord(write)) {
    err(path, "step_inconsistent", "a write step requires write: { path, content }");
    return;
  }
  checkUnknownKeys(write, WRITE_KEYS, path, err);
  requireNonEmptyString(write["path"], `${path}.path`, "path", err);
  if (typeof write["content"] !== "string") err(`${path}.content`, "wrong_type", "write content must be a string");
  if ("mode" in write && (typeof write["mode"] !== "number" || !Number.isInteger(write["mode"]))) {
    err(`${path}.mode`, "wrong_type", "write mode must be an integer");
  }
}

function validateSteps(
  steps: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!Array.isArray(steps)) {
    err(path, "wrong_type", "steps must be an array");
    return;
  }
  const seen = new Set<string>();
  steps.forEach((step, j) => {
    const p = `${path}[${j}]`;
    if (!isRecord(step)) {
      err(p, "not_object", "step must be an object");
      return;
    }
    checkUnknownKeys(step, STEP_KEYS, p, err);

    if (typeof step["id"] !== "string") {
      err(`${p}.id`, step["id"] === undefined ? "missing_field" : "wrong_type", "step id must be a string");
    } else if (seen.has(step["id"])) {
      err(`${p}.id`, "duplicate_step_id", `duplicate step id "${step["id"]}" within stage`);
    } else {
      seen.add(step["id"]);
    }

    requireDurationOrNull(step["timeout"], `${p}.timeout`, err);
    requireNonEmptyString(step["cwd"], `${p}.cwd`, "cwd", err, /* allowEmpty */ true);
    validateEnv(step["env"], `${p}.env`, err);

    // shell/cmd/raw/write consistency — the heart of the step contract. Three
    // shapes: exec (shell:false, cmd:string[]), write (shell:false, cmd:null,
    // write:{…}), and shell (shell:true, raw:string).
    const shell = step["shell"];
    if (typeof shell !== "boolean") {
      err(`${p}.shell`, "wrong_type", "shell must be a boolean");
    } else if (shell === false && step["cmd"] === null) {
      // write step
      if (step["raw"] !== null) err(`${p}.raw`, "step_inconsistent", "a write step requires raw: null");
      validateWrite(step["write"], `${p}.write`, err);
    } else if (shell === false) {
      if (!isStringArray(step["cmd"])) err(`${p}.cmd`, "step_inconsistent", "shell:false requires cmd: string[]");
      if (step["raw"] !== null) err(`${p}.raw`, "step_inconsistent", "shell:false requires raw: null");
      if ("write" in step) err(`${p}.write`, "step_inconsistent", "an exec step must not carry write");
    } else {
      if (typeof step["raw"] !== "string") err(`${p}.raw`, "step_inconsistent", "shell:true requires raw: string");
      if (step["cmd"] !== null) err(`${p}.cmd`, "step_inconsistent", "shell:true requires cmd: null");
      if ("write" in step) err(`${p}.write`, "step_inconsistent", "a shell step must not carry write");
    }
  });
}

function validateCacheKeys(
  cacheKeys: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!Array.isArray(cacheKeys)) {
    err(path, "wrong_type", "cacheKeys must be an array");
    return;
  }
  cacheKeys.forEach((ck, k) => {
    const p = `${path}[${k}]`;
    if (!isRecord(ck)) {
      err(p, "not_object", "cacheKey must be an object");
      return;
    }
    checkUnknownKeys(ck, CACHE_KEYS, p, err);
    if (ck["op"] !== "restore" && ck["op"] !== "save") err(`${p}.op`, "bad_cache_op", 'op must be "restore" or "save"');
    requireNonEmptyString(ck["path"], `${p}.path`, "path", err);
    requireNonEmptyString(ck["key"], `${p}.key`, "key", err);
    requireStringOrNull(ck["resolvedKey"], `${p}.resolvedKey`, err);
  });
}

function validateCredentials(
  credentials: unknown,
  path: string,
  supportsCredentials: boolean,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!Array.isArray(credentials)) {
    err(path, "wrong_type", "credentials must be an array");
    return;
  }
  // Fail-closed: a runtime that cannot inject credentials must reject any plan
  // that requires them, even though the IR field itself is additive.
  if (credentials.length > 0 && !supportsCredentials) {
    err(path, "unsupported_credentials", "plan requires credentials but this runtime does not support them");
    return;
  }
  const seenIds = new Set<string>();
  const seenEnv = new Set<string>();
  // Validate one declared env var: valid name + unique across the whole stage
  // (env, file, usernamePassword, and sshKey bindings all share the env namespace).
  const checkEnvVar = (value: unknown, fieldPath: string): void => {
    if (typeof value !== "string" || !ENV_NAME_RE.test(value)) {
      err(fieldPath, "bad_credentials", `binding env var must match ${ENV_NAME_RE}`);
    } else if (seenEnv.has(value)) {
      err(fieldPath, "duplicate_credential_env", `duplicate credential env binding "${value}" within stage`);
    } else {
      seenEnv.add(value);
    }
  };

  credentials.forEach((cred, k) => {
    const p = `${path}[${k}]`;
    if (!isRecord(cred)) {
      err(p, "not_object", "credential must be an object");
      return;
    }
    checkUnknownKeys(cred, CREDENTIAL_KEYS, p, err);
    requireNonEmptyString(cred["id"], `${p}.id`, "id", err);
    requireNonEmptyString(cred["type"], `${p}.type`, "type", err);

    const binding = cred["binding"];
    const bp = `${p}.binding`;
    if (!isRecord(binding) || typeof binding["kind"] !== "string") {
      err(bp, "bad_credentials", "credential binding must be an object with a string kind");
    } else {
      const allowed = CREDENTIAL_BINDING_KEYS[binding["kind"]];
      if (allowed === undefined) {
        err(`${bp}.kind`, "bad_credentials", `unknown credential binding kind "${String(binding["kind"])}"`);
      } else {
        checkUnknownKeys(binding, allowed, bp, err);
        switch (binding["kind"]) {
          case "env":
            checkEnvVar(binding["name"], `${bp}.name`);
            break;
          case "file":
            checkEnvVar(binding["pathVar"], `${bp}.pathVar`);
            break;
          case "usernamePassword":
            checkEnvVar(binding["userEnv"], `${bp}.userEnv`);
            checkEnvVar(binding["passEnv"], `${bp}.passEnv`);
            break;
          case "sshKey":
            checkEnvVar(binding["pathVar"], `${bp}.pathVar`);
            if ("passphraseEnv" in binding) checkEnvVar(binding["passphraseEnv"], `${bp}.passphraseEnv`);
            break;
        }
      }
    }

    if (typeof cred["id"] === "string") {
      if (seenIds.has(cred["id"])) err(`${p}.id`, "duplicate_credential_id", `duplicate credential id "${cred["id"]}" within stage`);
      else seenIds.add(cred["id"]);
    }
  });
}

function validateWhen(
  when: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!isRecord(when) || typeof when["kind"] !== "string") {
    err(path, "bad_when", "when must be an object with a string kind");
    return;
  }
  switch (when["kind"]) {
    case "always":
      ensureWhenKeys(when, ["kind"], path, err);
      return;
    case "branch":
      ensureWhenKeys(when, ["kind", "equals"], path, err);
      if (typeof when["equals"] !== "string") err(`${path}.equals`, "bad_when", "branch when requires equals: string");
      return;
    case "tag":
      ensureWhenKeys(when, ["kind", "matches"], path, err);
      if (typeof when["matches"] !== "string") err(`${path}.matches`, "bad_when", "tag when requires matches: string");
      return;
    case "dynamic":
      ensureWhenKeys(when, ["kind", "source"], path, err);
      if ("source" in when && typeof when["source"] !== "string")
        err(`${path}.source`, "bad_when", "dynamic when source must be a string");
      return;
    default:
      err(`${path}.kind`, "bad_when", `unknown when kind "${String(when["kind"])}"`);
  }
}

// --- cycle detection -------------------------------------------------------

function detectCycles(
  graph: ReadonlyMap<string, readonly string[]>,
  validIds: ReadonlySet<string>,
  err: (path: string, code: ValidationCode, message: string) => void,
  pathOf: (id: string) => string,
): void {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];
  const reported = new Set<string>();

  const visit = (node: string): void => {
    color.set(node, GRAY);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!validIds.has(next) || next === node) continue; // reported elsewhere
      const c = color.get(next) ?? WHITE;
      if (c === GRAY) {
        const cycle = stack.slice(stack.indexOf(next)).concat(next);
        const key = [...cycle].sort().join("|");
        if (!reported.has(key)) {
          reported.add(key);
          err(pathOf(next), "cycle", `dependency cycle: ${cycle.join(" -> ")}`);
        }
      } else if (c === WHITE) {
        visit(next);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  };

  for (const id of graph.keys()) {
    if ((color.get(id) ?? WHITE) === WHITE) visit(id);
  }
}

// --- small field helpers ---------------------------------------------------

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  basePath: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      err(basePath ? `${basePath}.${key}` : key, "unknown_field", `unknown field "${key}"`);
    }
  }
}

function ensureWhenKeys(
  when: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(when)) {
    if (!set.has(key)) err(`${path}.${key}`, "bad_when", `unexpected field "${key}" for when kind`);
  }
}

function requireBoolean(
  v: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (typeof v !== "boolean") err(path, v === undefined ? "missing_field" : "wrong_type", `${path} must be a boolean`);
}

function requireStringOrNull(
  v: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (v !== null && typeof v !== "string") err(path, "wrong_type", `${path} must be a string or null`);
}

/** A timeout: `null`, or a duration the runtime can actually parse. Catching this
 *  here means a typo fails `flow validate` instead of throwing mid-stage. */
function requireDurationOrNull(
  v: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  requireStringOrNull(v, path, err);
  if (typeof v !== "string") return;
  if (isUnitlessDuration(v)) {
    const n = v.trim();
    err(path, "bad_duration", `duration ${JSON.stringify(v)} has no unit — did you mean "${n}s"? (a bare number is milliseconds)`);
    return;
  }
  try {
    parseDuration(v);
  } catch {
    // validate never throws; turn the parse failure into an error entry.
    err(path, "bad_duration", `invalid duration ${JSON.stringify(v)} — use 500ms, 30s, 10m or 2h`);
  }
}

function requireNonEmptyString(
  v: unknown,
  path: string,
  field: string,
  err: (path: string, code: ValidationCode, message: string) => void,
  allowEmpty = false,
): void {
  if (typeof v !== "string") err(path, v === undefined ? "missing_field" : "wrong_type", `${field} must be a string`);
  else if (!allowEmpty && v.length === 0) err(path, "empty_name", `${field} must not be empty`);
}

function validateEnv(
  v: unknown,
  path: string,
  err: (path: string, code: ValidationCode, message: string) => void,
): void {
  if (!isRecord(v)) {
    err(path, "wrong_type", "env must be an object");
    return;
  }
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== "string") err(`${path}.${k}`, "wrong_type", "env values must be strings");
  }
}

function indexOfStageId(stages: readonly unknown[], id: string): number {
  return stages.findIndex((s) => isRecord(s) && s["id"] === id);
}
