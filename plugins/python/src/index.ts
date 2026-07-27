/**
 * @flowwright/plugin-python — the standard Python shared library.
 *
 * Typed, composable stage builders for the full Python CI lifecycle — install,
 * format, lint (Ruff), typecheck (mypy), test (pytest), build (packaging), and
 * publish — across the three common package managers (pip, uv, poetry). Compose
 * `pythonStages(...)` into your own pipeline (wrap it in `group("py", …)` to
 * namespace the ids), or use `pythonServicePipeline` for the whole thing.
 * Optional stages (format/typecheck/build/publish) are off by default.
 */
import { pipeline, stage, sh, cache, artifact, hashFiles } from "@flowwright/core";
import type { PipelineDefinition, StageDefinition, ShOptions } from "@flowwright/core";

export type PythonPackageManager = "pip" | "uv" | "poetry";

/**
 * A toggle for an optional stage: `true` to use the default command, `false` to
 * skip it, or a string to run a custom shell command instead.
 */
export type StageToggle = boolean | string;

/** Options for the {@link PythonPipelineOptions.publish} release stage. */
export interface PythonPublishOptions {
  /** Credential id to bind (as the PyPI token). Default `"pypi-token"`. */
  credential?: string;
}

export interface PythonPipelineOptions {
  /** Pipeline name (only used by {@link pythonServicePipeline}). Default `"python-service"`. */
  name?: string;
  /** Package manager. Default `"pip"`. */
  packageManager?: PythonPackageManager;
  /** Cache the in-project `.venv` keyed by the lockfile. Default `true` (uv/poetry only). */
  cache?: boolean;
  /** Install dependencies. Default `true`. */
  install?: StageToggle;
  /** Run `ruff format --check`. Default `false`. */
  format?: StageToggle;
  /** Run `ruff check`. Default `true`. */
  lint?: StageToggle;
  /** Run `mypy`. Default `false`. */
  typecheck?: StageToggle;
  /** Run `pytest`. Default `true`. */
  test?: StageToggle;
  /** Build a distribution (sdist + wheel). Default `false`. */
  build?: StageToggle;
  /** Build output uploaded as an artifact. Default `"dist"`. */
  artifactPath?: string;
  /**
   * Add a Publish stage after build. `true` uses defaults. Auth uses a PyPI token
   * credential bound to the tool's env var. Note: the local `flow run` does not
   * inject credentials — the server/worker does.
   */
  publish?: boolean | PythonPublishOptions;
}

const INSTALL: Record<PythonPackageManager, string[]> = {
  pip: ["pip", "install", "-r", "requirements.txt"],
  uv: ["uv", "sync", "--frozen"],
  poetry: ["poetry", "install"],
};

const LOCKFILE: Record<PythonPackageManager, string> = {
  pip: "requirements.txt",
  uv: "uv.lock",
  poetry: "poetry.lock",
};

const BUILD: Record<PythonPackageManager, string[]> = {
  pip: ["python", "-m", "build"],
  uv: ["uv", "build"],
  poetry: ["poetry", "build"],
};

const PUBLISH_TOKEN_ENV: Record<PythonPackageManager, string> = {
  pip: "TWINE_PASSWORD",
  uv: "UV_PUBLISH_TOKEN",
  poetry: "POETRY_PYPI_TOKEN_PYPI",
};

/** Whether a toggle is enabled, given its default. */
function enabled(toggle: StageToggle | undefined, fallback: boolean): boolean {
  return toggle === undefined ? fallback : toggle !== false;
}

/** Run a toggle: a custom string goes through the shell, otherwise the argv form. */
async function runToggle(toggle: StageToggle | undefined, argv: string[], opts?: ShOptions): Promise<void> {
  if (typeof toggle === "string") await sh.raw(toggle, opts);
  else await sh(argv, opts);
}

/**
 * The standard Python stages, as a composable list. Stages carry explicit ids
 * and are wired with `needs`: checks depend on install, build depends on the
 * checks, publish depends on build. Compose the list directly, or wrap it in
 * `group("py", pythonStages(...))` to namespace the ids.
 */
export function pythonStages(options: Omit<PythonPipelineOptions, "name"> = {}): StageDefinition[] {
  const pm = options.packageManager ?? "pip";
  const useCache = (options.cache ?? true) && pm !== "pip"; // pip has no in-project venv to cache
  const installEnabled = enabled(options.install, true);
  const buildEnabled = enabled(options.build, false);

  // See nodeStages: an option this configuration cannot honor throws rather than
  // silently doing nothing. Only explicitly passed values count — `cache` defaults
  // to true, so plain `pythonStages({ packageManager: "pip" })` must stay quiet.
  if ((options as PythonPipelineOptions).name !== undefined) {
    throw new Error("pythonStages: name is only used by pythonServicePipeline()");
  }
  if (options.artifactPath !== undefined && !buildEnabled) {
    throw new Error("pythonStages: artifactPath is set but build is disabled — nothing would be produced");
  }
  if (options.cache === true && !installEnabled) {
    throw new Error("pythonStages: cache is enabled but install is disabled — there is nothing to cache");
  }
  if (options.cache === true && pm === "pip") {
    throw new Error("pythonStages: cache is enabled but pip has no in-project venv to cache");
  }
  const baseNeeds = installEnabled ? ["install"] : [];
  // Poetry keeps its venv in the project (so `.venv` is cacheable and `run` finds it).
  const pmEnv: ShOptions | undefined = pm === "poetry" ? { env: { POETRY_VIRTUALENVS_IN_PROJECT: "true" } } : undefined;
  /** Prefix a tool invocation with the package manager's runner. */
  const runTool = (argv: string[]): string[] => (pm === "uv" ? ["uv", "run", ...argv] : pm === "poetry" ? ["poetry", "run", ...argv] : argv);

  const stages: StageDefinition[] = [];

  if (installEnabled) {
    const lockfile = LOCKFILE[pm];
    stages.push(
      stage("Install", {
        id: "install",
        run: async () => {
          const key = useCache ? `${pm}-deps-${await hashFiles(lockfile)}` : null;
          if (key !== null) await cache.restore(".venv", { key });
          await runToggle(options.install, INSTALL[pm], pmEnv);
          if (key !== null) await cache.save(".venv", { key });
        },
      }),
    );
  }

  const checks: string[] = [];
  const addTool = (name: string, id: string, toggle: StageToggle | undefined, fallback: boolean, argv: string[]): void => {
    if (!enabled(toggle, fallback)) return;
    stages.push(stage(name, { id, needs: baseNeeds, run: async () => runToggle(toggle, runTool(argv), pmEnv) }));
    checks.push(id);
  };

  addTool("Format", "format", options.format, false, ["ruff", "format", "--check", "."]);
  addTool("Lint", "lint", options.lint, true, ["ruff", "check", "."]);
  addTool("Typecheck", "typecheck", options.typecheck, false, ["mypy", "."]);
  addTool("Test", "test", options.test, true, ["pytest"]);

  if (buildEnabled) {
    const artifactPath = options.artifactPath ?? "dist";
    const buildNeeds = checks.length > 0 ? checks : baseNeeds;
    stages.push(
      stage("Build", {
        id: "build",
        needs: buildNeeds,
        produces: [artifactPath],
        run: async () => {
          await runToggle(options.build, BUILD[pm], pmEnv);
          await artifact.upload(artifactPath);
        },
      }),
    );
  }

  if (options.publish !== undefined && options.publish !== false) {
    const p = typeof options.publish === "object" ? options.publish : {};
    const publishNeeds = buildEnabled ? ["build"] : checks.length > 0 ? checks : baseNeeds;
    stages.push(
      stage("Publish", {
        id: "publish",
        needs: publishNeeds,
        credentials: [{ id: p.credential ?? "pypi-token", as: "secretText", env: PUBLISH_TOKEN_ENV[pm] }],
        run: async () => {
          if (pm === "pip") await sh.raw("twine upload dist/*", { env: { TWINE_USERNAME: "__token__" } });
          else if (pm === "uv") await sh(["uv", "publish"]);
          else await sh(["poetry", "publish"], pmEnv);
        },
      }),
    );
  }

  return stages;
}

/** A complete Python service pipeline built from {@link pythonStages}. */
export function pythonServicePipeline(options: PythonPipelineOptions = {}): PipelineDefinition {
  const { name, ...rest } = options;
  return pipeline({ name: name ?? "python-service", stages: pythonStages(rest) });
}
