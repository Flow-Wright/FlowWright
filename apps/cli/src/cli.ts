#!/usr/bin/env node
/** `flow` CLI entry point: parse args, dispatch a command, exit with its code. */
import "./suppress-warnings.js";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runCommand, explainCommand, validateCommand, initCommand, listCommand, logsCommand, backupCommand, cleanCommand, doctorCommand } from "./commands.js";
import { migrateCommand } from "./migrate.js";
import { exportCommand } from "./export.js";
import { isReporterKind, type RunFlags } from "./reporters/index.js";
import type { Io } from "./io.js";

/** node:sqlite is flag-gated before Node 24. Re-exec with the flag if a history
 * command needs it and it isn't available. */
async function ensureSqlite(): Promise<boolean> {
  return import("node:sqlite").then(
    () => true,
    () => false,
  );
}

/**
 * Re-exec under `--experimental-sqlite` (Node < 24). Spawns asynchronously and
 * forwards termination signals to the child so long-running commands (e.g.
 * `run --watch`) can shut down gracefully — `spawnSync` would block the event loop
 * and let SIGTERM kill this wrapper (exit code null), orphaning the child.
 */
function reexecWithSqlite(): Promise<number> {
  return new Promise<number>((resolve) => {
    const child = spawn(process.execPath, ["--experimental-sqlite", fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
      stdio: "inherit",
      env: { ...process.env, FW_SQLITE_REEXEC: "1" },
    });
    const forward = (signal: NodeJS.Signals): void => {
      // Override the wrapper's default (terminate) and relay to the real process.
      if (!child.killed) child.kill(signal);
    };
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    child.on("error", () => resolve(1));
    child.on("exit", (code, signal) => {
      process.removeListener("SIGINT", forward);
      process.removeListener("SIGTERM", forward);
      // Child exited cleanly → propagate its code. Killed by a signal we
      // forwarded → treat as a clean stop (the child chose not to catch it).
      resolve(code ?? (signal ? 0 : 1));
    });
  });
}

// Read from the package's own package.json so `--version` tracks the changeset
// bump automatically (dist/cli.js → ../package.json is the package root).
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const HELP = `FlowWright — local-first TypeScript pipelines

Usage:
  flow <command> [options]

Commands:
  run         Run the pipeline
  explain     Print the execution plan without running it
  validate    Load and validate the pipeline
  init        Scaffold a starter pipeline.ts (--plugins uses @flowwright/plugin-node)
  list        Show recent runs
  logs        Show logs for a run (logs [run-id|latest] [--stage <name>])
  backup      Snapshot the local run-history DB (backup <path>)
  clean       Purge local run history + logs (--all also clears the cache)
  doctor      Check the environment for running pipelines (local/CI)
  migrate     Scan a Jenkinsfile → suggested pipeline.ts (migrate jenkinsfile <path>)
  export      Print a CI wrapper config (export github-actions|gitlab-ci|jenkins)

The CLI runs pipelines locally and nothing else. Teams, projects, users/tokens,
remote runs and the web UI are the app suite (flowwright-server / flowwright-worker
+ web UI) — managed there, not from the CLI.

Options:
  -f, --file <path>       Pipeline file (default: pipeline.ts)
  -j, --concurrency <N>   Run up to N stages in parallel over the DAG (default: 1)
  -w, --watch             Re-run on file changes (run)
      --reporter <kind>   pretty | ci | github | gitlab | json (auto-detected in CI)
      --junit <path>      Also write a JUnit XML report (run)
      --json              Shorthand for --reporter json (run)
      --stage <name>      Filter to one stage (logs)
      --all               Also clear the cache (clean)
      --out <path>        Write the suggested pipeline.ts (migrate)
      --no-history        Don't record this run to history (run)
      --no-docker         Run container stages on the host instead of Docker (run)
      --no-color          Disable colored output
  -h, --help              Show this help
      --version           Show version
`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      file: { type: "string", short: "f" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
      concurrency: { type: "string", short: "j" },
      watch: { type: "boolean", short: "w" },
      json: { type: "boolean" },
      reporter: { type: "string" },
      junit: { type: "string" },
      stage: { type: "string" },
      all: { type: "boolean" },
      out: { type: "string" },
      "no-history": { type: "boolean" },
      "no-docker": { type: "boolean" },
      "no-color": { type: "boolean" },
      plugins: { type: "boolean" },
    },
  });

  if (values.version === true) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const command = positionals[0];
  if (values.help === true || command === undefined || command === "help") {
    process.stdout.write(HELP);
    return command === undefined ? 1 : 0;
  }

  const color = values["no-color"] !== true && process.stdout.isTTY === true && process.env["NO_COLOR"] === undefined;
  const io: Io = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    cwd: process.cwd(),
    color,
    json: values.json === true,
    env: process.env,
  };
  const file = values.file ?? "pipeline.ts";

  const flags: RunFlags = {};
  if (isReporterKind(values.reporter)) flags.reporter = values.reporter;
  else if (values.reporter !== undefined) {
    io.err(`unknown reporter: ${values.reporter}\n`);
    return 1;
  }
  if (values.junit !== undefined) flags.junit = values.junit;
  if (values["no-history"] === true) flags.noHistory = true;
  if (values["no-docker"] === true) flags.noDocker = true;
  if (values.watch === true) flags.watch = true;
  if (values.concurrency !== undefined) {
    const n = Number(values.concurrency);
    if (!Number.isInteger(n) || n < 1) {
      io.err(`--concurrency must be a positive integer\n`);
      return 1;
    }
    flags.concurrency = n;
  }

  // Run history uses node:sqlite (flag-gated < Node 24); re-exec with the flag if needed.
  const needsSqlite =
    (command === "run" && flags.noHistory !== true) ||
    command === "list" ||
    command === "backup" ||
    command === "logs";
  if (needsSqlite && process.env.FW_SQLITE_REEXEC !== "1" && !(await ensureSqlite())) {
    return await reexecWithSqlite();
  }

  switch (command) {
    case "run":
      return runCommand(file, io, flags);
    case "explain":
      return explainCommand(file, io);
    case "validate":
      return validateCommand(file, io);
    case "init":
      return initCommand(io, values.plugins === true);
    case "list":
      return listCommand(io);
    case "backup":
      return backupCommand(io, positionals[1]);
    case "logs":
      return logsCommand(io, positionals[1], values.stage);
    case "clean":
      return cleanCommand(io, values.all === true);
    case "doctor":
      return doctorCommand(file, io);
    case "migrate": {
      // Support both `migrate jenkinsfile <path>` and `migrate <path>`.
      const file = positionals[1] === "jenkinsfile" ? positionals[2] : positionals[1];
      return migrateCommand(io, file, values.out);
    }
    case "export":
      return exportCommand(io, positionals[1]);
    default:
      io.err(`unknown command: ${command}\n\n${HELP}`);
      return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
