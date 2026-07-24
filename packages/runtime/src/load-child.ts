/**
 * Loader child process. Run via `node --import tsx load-child <pipeline-file>`.
 *
 * It imports the user's `pipeline.ts`, resolves `@flowwright/core` **from the
 * pipeline's own location** (so the recording singleton is the same instance the
 * pipeline imports — not the CLI's copy), builds the IR there, and prints it as
 * JSON after a marker. Only the serializable IR crosses back to the parent.
 */
import { createRequire, register } from "node:module";
import Module from "node:module";
import { pathToFileURL } from "node:url";
import { PLAN_MARKER } from "./load-marker.js";

// The authoring SDK (`@flowwright/core` + plugins) must resolve to the *runtime's* built copies,
// not the checked-out repo's — which may be absent (no node_modules), unbuilt (its own source), or
// a different version. Intercept BOTH module systems so it works for any repo regardless of
// "type":"module" — including non-JS repos (Java/Go/Python) whose pipeline.ts loads as CJS: the CJS
// resolver (Module._resolveFilename, tsx's path for a non-ESM pipeline) and the ESM resolver
// (register hook). A package the runtime lacks falls through to normal checkout resolution. Scope:
// this definition-load child only; stages run against the repo's own deps.
const sdkAnchor = import.meta.url;
const sdkRequire = createRequire(sdkAnchor);
const isSdk = (s: string): boolean =>
  s === "@flowwright/core" || s.startsWith("@flowwright/core/") || s.startsWith("@flowwright/plugin-");

type Resolver = { _resolveFilename(request: string, ...rest: unknown[]): string };
const cjsResolve = (Module as unknown as Resolver)._resolveFilename;
(Module as unknown as Resolver)._resolveFilename = function (request, ...rest) {
  if (isSdk(request)) { try { return sdkRequire.resolve(request); } catch { /* fall through */ } }
  return cjsResolve.call(this, request, ...(rest as []));
};

const sdkHook =
  `export async function resolve(spec, ctx, next) {` +
  `  if (spec === "@flowwright/core" || spec.startsWith("@flowwright/core/") || spec.startsWith("@flowwright/plugin-")) {` +
  `    try { return await next(spec, { ...ctx, parentURL: ${JSON.stringify(sdkAnchor)} }); } catch {}` +
  `  }` +
  `  return next(spec, ctx);` +
  `}`;
register("data:text/javascript," + encodeURIComponent(sdkHook), sdkAnchor);

async function main(): Promise<void> {
  const file = process.argv[2];
  if (file === undefined) {
    process.stderr.write("usage: load-child <pipeline-file>\n");
    process.exitCode = 2;
    return;
  }

  const fileUrl = pathToFileURL(file).href;
  const mod = (await import(fileUrl)) as { default?: unknown };
  const def = mod.default;
  if (def === null || typeof def !== "object" || !("stages" in def) || !("name" in def)) {
    process.stderr.write(`${file} must default-export a pipeline()\n`);
    process.exitCode = 2;
    return;
  }

  // Prefer the builder the definition carries (its own core instance — the same
  // one its sh/cache/artifact use). Falls back to resolving core from the
  // pipeline's location for older definitions.
  const build = (def as Record<symbol, unknown>)[Symbol.for("flowwright.buildExecutionPlan")];
  let plan: unknown;
  if (typeof build === "function") {
    plan = await (build as (d: unknown) => Promise<unknown>)(def);
  } else {
    const core = (await import(pathToFileURL(sdkRequire.resolve("@flowwright/core")).href)) as typeof import("@flowwright/core");
    plan = await core.buildExecutionPlan(def as Parameters<typeof core.buildExecutionPlan>[0]);
  }
  process.stdout.write(PLAN_MARKER + JSON.stringify(plan));
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exitCode = 1;
});
