/**
 * @flowwright/plugin-node — the standard Node.js shared library.
 *
 * Typed, composable stage builders for the full Node CI lifecycle — install,
 * format, lint, typecheck, test (optionally a Node-version matrix), audit, build
 * (with artifact), and publish — a reusable shared library.
 * Compose `nodeStages(...)` into your own pipeline (wrap it in
 * `group("ci", …)` to namespace the ids), or use `nodeServicePipeline` for the
 * whole thing. Optional stages (format/typecheck/audit/publish) are off by default.
 *
 */
import { pipeline, stage, sh, cache, artifact, hashFiles } from "@flowwright/core";
import type { PipelineDefinition, StageDefinition } from "@flowwright/core";

export type PackageManager = "npm" | "pnpm" | "yarn";

/**
 * A toggle for an optional stage: `true` to use the default command, `false` to
 * skip it, or a string to run a custom shell command instead.
 */
export type StageToggle = boolean | string;

/** Options for the {@link NodePipelineOptions.publish} release stage. */
export interface PublishOptions {
  /** Pass `--provenance`. Default `false`. */
  provenance?: boolean;
  /** Pass `--access <access>`. */
  access?: "public" | "restricted";
  /** Credential id to bind (as `NPM_TOKEN`). Default `"npm-token"`. */
  credential?: string;
}

export interface NodePipelineOptions {
  /** Pipeline name (only used by {@link nodeServicePipeline}). Default `"node-service"`. */
  name?: string;
  /** Package manager. Default `"pnpm"`. */
  packageManager?: PackageManager;
  /** Cache `node_modules` keyed by the lockfile. Default `true`. */
  cache?: boolean;
  /** Install dependencies. Default `true`. */
  install?: StageToggle;
  /** Run the `format` script (e.g. a Prettier check). Default `false`. */
  format?: StageToggle;
  /** Run the `lint` script. Default `true`. */
  lint?: StageToggle;
  /** Run the `typecheck` script. Default `false`. */
  typecheck?: StageToggle;
  /**
   * Run the `test` script. Default `true`. For coverage, pass a custom command,
   * e.g. `test: "vitest run --coverage"`.
   */
  test?: StageToggle;
  /** Run `<pm> audit`. Default `false`. A string tunes it, e.g. `"npm audit --audit-level=high"`. */
  audit?: StageToggle;
  /** Run the `build` script. Default `true`. */
  build?: StageToggle;
  /** Upload this path as an artifact after a successful build. */
  artifactPath?: string;
  /** Pin every stage to `container: "node:<v>"` for a reproducible toolchain. */
  nodeVersion?: string;
  /**
   * Fan the test stage across Node versions, one container per version, run in
   * parallel under `-j`. Overrides {@link nodeVersion} for the test stage.
   */
  nodeVersions?: string[];
  /**
   * Add a Publish stage (`npm publish`) after build. Auth follows the usual CI
   * convention: a repo `.npmrc` with `//registry/:_authToken=${NPM_TOKEN}` plus
   * the injected `NPM_TOKEN` credential. `true` uses defaults. Note: the local
   * `flow run` does not inject credentials — the server/worker does.
   */
  publish?: boolean | PublishOptions;
}

const INSTALL_ARGV: Record<PackageManager, string[]> = {
  npm: ["npm", "ci"],
  pnpm: ["pnpm", "install", "--frozen-lockfile"],
  yarn: ["yarn", "install", "--frozen-lockfile"],
};

const LOCKFILE: Record<PackageManager, string> = {
  npm: "package-lock.json",
  pnpm: "pnpm-lock.yaml",
  yarn: "yarn.lock",
};

/** Whether a toggle is enabled, given its default. */
function enabled(toggle: StageToggle | undefined, fallback: boolean): boolean {
  return toggle === undefined ? fallback : toggle !== false;
}

/** Run a toggle: a custom string goes through the shell, otherwise the argv form. */
async function runToggle(toggle: StageToggle | undefined, argv: string[]): Promise<void> {
  if (typeof toggle === "string") await sh.raw(toggle);
  else await sh(argv);
}

/** Sanitize a value into an id fragment: non-alphanumerics → `-`, e.g. `20.11` → `20-11`. */
function idPart(v: string): string {
  return v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";
}

/**
 * The standard Node.js stages, as a composable list. Stages carry explicit ids
 * and are wired with `needs`: checks depend on install, build depends on the
 * checks, publish depends on build. Compose the list directly, or wrap it in
 * `group("ci", nodeStages(...))` to namespace the ids.
 */
export function nodeStages(options: Omit<NodePipelineOptions, "name"> = {}): StageDefinition[] {
  const pm = options.packageManager ?? "pnpm";
  const useCache = options.cache ?? true;
  const installEnabled = enabled(options.install, true);
  const buildEnabled = enabled(options.build, true);

  // An option this configuration cannot honor is a plan-time error, not a silent
  // no-op. Guards read the raw options: only an explicitly passed value is a
  // contradiction — a default the config can't use is just narrowed. The runtime
  // checks back up the types, since `flow validate` runs pipeline.ts through tsx
  // without typechecking it.
  if ((options as NodePipelineOptions).name !== undefined) {
    throw new Error("nodeStages: name is only used by nodeServicePipeline()");
  }
  if (options.artifactPath !== undefined && !buildEnabled) {
    throw new Error("nodeStages: artifactPath is set but build is disabled — nothing would be produced");
  }
  if (options.cache === true && !installEnabled) {
    throw new Error("nodeStages: cache is enabled but install is disabled — there is nothing to cache");
  }
  const baseNeeds = installEnabled ? ["install"] : [];
  const container = options.nodeVersion !== undefined ? `node:${options.nodeVersion}` : undefined;
  /** Pin a stage's options to the configured Node container, if any. */
  const withContainer = <T extends object>(o: T): T => (container !== undefined ? { ...o, container } : o);

  const stages: StageDefinition[] = [];

  if (installEnabled) {
    const lockfile = LOCKFILE[pm];
    stages.push(
      stage(
        "Install",
        withContainer({
          id: "install",
          run: async () => {
            const key = useCache ? `${pm}-deps-${await hashFiles(lockfile)}` : null;
            if (key !== null) await cache.restore("node_modules", { key });
            await runToggle(options.install, INSTALL_ARGV[pm]);
            if (key !== null) await cache.save("node_modules", { key });
          },
        }),
      ),
    );
  }

  const checks: string[] = [];
  const addStage = (name: string, id: string, toggle: StageToggle | undefined, argv: string[]): void => {
    stages.push(stage(name, withContainer({ id, needs: baseNeeds, run: async () => runToggle(toggle, argv) })));
    checks.push(id);
  };
  const addScript = (name: string, id: string, script: string, toggle: StageToggle | undefined, fallback: boolean): void => {
    if (enabled(toggle, fallback)) addStage(name, id, toggle, [pm, "run", script]);
  };

  addScript("Format", "format", "format", options.format, false);
  addScript("Lint", "lint", "lint", options.lint, true);
  addScript("Typecheck", "typecheck", "typecheck", options.typecheck, false);

  // Test: a per-version matrix (parallel siblings, each in its own container) or a single stage.
  const versions = options.nodeVersions ?? [];
  if (versions.length > 0) {
    for (const v of versions) {
      const id = `test-node-${idPart(v)}`;
      stages.push(
        stage(`Test (node=${v})`, {
          id,
          needs: baseNeeds,
          container: `node:${v}`,
          run: async () => runToggle(options.test, [pm, "run", "test"]),
        }),
      );
      checks.push(id);
    }
  } else {
    addScript("Test", "test", "test", options.test, true);
  }

  if (enabled(options.audit, false)) addStage("Audit", "audit", options.audit, [pm, "audit"]);

  if (buildEnabled) {
    const buildNeeds = checks.length > 0 ? checks : baseNeeds;
    stages.push(
      stage(
        "Build",
        withContainer({
          id: "build",
          needs: buildNeeds,
          ...(options.artifactPath !== undefined ? { produces: [options.artifactPath] } : {}),
          run: async () => {
            await runToggle(options.build, [pm, "run", "build"]);
            if (options.artifactPath !== undefined) await artifact.upload(options.artifactPath);
          },
        }),
      ),
    );
  }

  if (options.publish !== undefined && options.publish !== false) {
    const p = options.publish === true ? {} : options.publish;
    const publishNeeds = buildEnabled ? ["build"] : checks.length > 0 ? checks : baseNeeds;
    const argv = [
      "npm",
      "publish",
      ...(p.access !== undefined ? ["--access", p.access] : []),
      ...(p.provenance === true ? ["--provenance"] : []),
    ];
    stages.push(
      stage(
        "Publish",
        withContainer({
          id: "publish",
          needs: publishNeeds,
          credentials: [p.credential ?? "npm-token"],
          run: async () => {
            await sh(argv);
          },
        }),
      ),
    );
  }

  return stages;
}

/** A complete Node.js service pipeline built from {@link nodeStages}. */
export function nodeServicePipeline(options: NodePipelineOptions = {}): PipelineDefinition {
  const { name, ...rest } = options;
  return pipeline({ name: name ?? "node-service", stages: nodeStages(rest) });
}
