/**
 * Configuration-as-code loader: read the server/worker config file (YAML or JSON),
 * validate it against the api-contract schema, and resolve its secret references.
 * This is the only place that touches the filesystem for config — api-contract owns
 * the *shape*, this owns the *IO*.
 *
 * Failure policy is the caller's: at boot a bad file should abort (`process.exit`);
 * on reload it must be kept non-fatal (log + keep the prior good config), so this
 * module only ever returns a `Result` and never throws on a malformed file.
 *
 * Keeps configuration-as-code parsing independent from the process that applies
 * the loaded values.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  fail,
  ok,
  parseServerConfigFile,
  parseWorkerConfigFile,
  type Result,
  type SecretRef,
  type ServerConfigFile,
  type WorkerConfigFile,
} from "@flowwright/api-contract";

// Re-export the config-file contract types so app hosts (server/worker) can import
// them from @flowwright/control-plane without taking a direct dependency on api-contract.
export type { SecretRef, ServerConfigFile, WorkerConfigFile, PolicyFile } from "@flowwright/api-contract";
export { parsePolicy } from "@flowwright/api-contract";

/** Resolve the config-file path: `FW_CONFIG_FILE` (abs or cwd-relative) wins,
 * else `<dataDir>/<defaultName>`. */
export function configFilePath(env: NodeJS.ProcessEnv, cwd: string, dataDir: string, defaultName: string | readonly string[]): string {
  const override = env.FW_CONFIG_FILE?.trim();
  if (override !== undefined && override !== "") return resolve(cwd, override);
  const names = Array.isArray(defaultName) ? defaultName : [defaultName];
  for (const name of names) {
    const path = resolve(dataDir, name);
    if (existsSync(path)) return path;
  }
  return resolve(dataDir, names[0] ?? "");
}

/** Read + parse a YAML/JSON config file. Returns `null` when the file is absent
 * (env-only mode), an error for unreadable/malformed content. */
function readConfigDoc(path: string): Result<unknown | null> {
  if (!existsSync(path)) return ok(null);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return fail(`cannot read config file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return ok(parseYaml(text) ?? {});
  } catch (err) {
    return fail(`invalid YAML/JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function loadServerConfigFile(path: string): Result<ServerConfigFile | null> {
  const doc = readConfigDoc(path);
  if (!doc.ok) return doc;
  if (doc.value === null) return ok(null);
  const parsed = parseServerConfigFile(doc.value);
  if (!parsed.ok) return fail(`${path}: ${parsed.error.error}`);
  return ok(parsed.value);
}

export function loadWorkerConfigFile(path: string): Result<WorkerConfigFile | null> {
  const doc = readConfigDoc(path);
  if (!doc.ok) return doc;
  if (doc.value === null) return ok(null);
  const parsed = parseWorkerConfigFile(doc.value);
  if (!parsed.ok) return fail(`${path}: ${parsed.error.error}`);
  return ok(parsed.value);
}

/** Resolve a secret reference to its value: an env var or a file's trimmed contents.
 * Secrets are never literals in the file, so resolution is the only way to a value. */
export function resolveSecretRef(ref: SecretRef, env: NodeJS.ProcessEnv): Result<string> {
  if ("fromEnv" in ref) {
    const v = env[ref.fromEnv];
    if (v === undefined || v === "") return fail(`secret env var ${ref.fromEnv} is not set`);
    return ok(v);
  }
  if (!existsSync(ref.fromFile)) return fail(`secret file ${ref.fromFile} does not exist`);
  try {
    return ok(readFileSync(ref.fromFile, "utf8").trim());
  } catch (err) {
    return fail(`cannot read secret file ${ref.fromFile}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
