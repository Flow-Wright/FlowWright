/**
 * `flow` subcommands. Each takes an {@link Io} and returns an exit code.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stageNeedsContainerRuntime, validateExecutionPlan, type ExecEvent, type ValidationError, type WhenDescriptor } from "@flowwright/core";
import {
  runPlan,
  topoSort,
  openRunStore,
  createHistorySubscriber,
  loadPlan,
  DockerExecutor,
  isDockerAvailable,
  type RunRow,
  type RunStore,
  type StepExecutor,
} from "@flowwright/runtime";
import { detectGit } from "./git.js";
import { makeColor, formatDuration, type Palette } from "./format.js";
import { buildEmit, type RunFlags } from "./reporters/index.js";
import { detectProject, scaffoldPipeline, scaffoldPluginPipeline } from "./scaffold.js";
import { watchProject } from "./watch.js";
import type { Io } from "./io.js";

export async function runCommand(file: string, io: Io, flags: RunFlags = {}): Promise<number> {
  if (flags.watch === true) return runWatch(file, io, flags);
  return withInterrupt(io, (signal) => executeRun(file, io, flags, signal));
}

/**
 * Ctrl-C (or SIGTERM from a CI runner) aborts the run so it can finish its reports —
 * the JUnit file and the job summary are written from `run.finished`, which only fires
 * on a graceful abort. A second press gives up: registering a SIGINT listener overrides
 * Node's default terminate, so without an explicit exit the user would be stuck.
 *
 * Only the one-shot path is wrapped. Watch mode re-enters `executeRun` per save and has
 * its own SIGINT handler, so wrapping it would register a listener per iteration.
 */
async function withInterrupt(io: Io, fn: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const ac = new AbortController();
  let armed = true;
  const onSignal = (): void => {
    if (!armed) process.exit(CANCELLED_EXIT);
    armed = false;
    io.err("\ncancelling… (Ctrl-C again to force)\n");
    ac.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    return await fn(ac.signal);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/** Shell convention for "terminated by SIGINT"; matches what runPlan returns. */
const CANCELLED_EXIT = 130;

async function executeRun(file: string, io: Io, flags: RunFlags, signal?: AbortSignal): Promise<number> {
  const c = makeColor(io.color);
  const plan = await loadPlan(file).catch((e: unknown) => e as Error);
  if (plan instanceof Error) {
    io.err(`${c.red("error:")} ${plan.message}\n`);
    return 1;
  }

  const validation = validateExecutionPlan(plan);
  if (!validation.ok) {
    printErrors(validation.errors, io);
    return 1;
  }

  const git = detectGit(io.cwd);
  const report = buildEmit(io, flags);

  let executor: StepExecutor | undefined;
  if (validation.plan.stages.some(stageNeedsContainerRuntime) && flags.noDocker !== true) {
    if (isDockerAvailable()) executor = new DockerExecutor();
    else io.err(`${c.dim("(docker not found — running container stages on the host)")}\n`);
  }

  let store: RunStore | null = null;
  let emit: (e: ExecEvent) => void = report;
  if (flags.noHistory !== true) {
    try {
      store = await openRunStore(resolve(io.cwd, ".flowwright", "state.db"));
      const history = createHistorySubscriber({ store, logsDir: resolve(io.cwd, ".flowwright", "runs"), git, triggeredBy: "cli" });
      // History first: it is a silent sink, so the order is unobservable — but it means
      // a throw from any reporter can no longer leave the run row stuck at `running`.
      emit = (e) => {
        history(e);
        report(e);
      };
    } catch (err) {
      io.err(`${c.dim(`(run history off: ${err instanceof Error ? err.message : String(err)})`)}\n`);
      store = null;
    }
  }

  try {
    const result = await runPlan(validation.plan, {
      emit,
      cwd: io.cwd,
      env: process.env as Record<string, string>,
      git,
      ...(executor ? { executor } : {}),
      ...(flags.concurrency !== undefined ? { concurrency: flags.concurrency } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    return result.exitCode;
  } finally {
    store?.close();
  }
}

/** Run once, then re-run whenever a project file changes, until Ctrl-C. */
async function runWatch(file: string, io: Io, flags: RunFlags): Promise<number> {
  const c = makeColor(io.color);
  let running = false;
  let pending = false;

  const once = async (): Promise<void> => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    io.out(`\n${c.dim("─".repeat(48))}\n`);
    await executeRun(file, io, { ...flags, watch: false, noHistory: true });
    io.out(`${c.dim("watching for changes… (Ctrl-C to stop)")}\n`);
    running = false;
    if (pending) {
      pending = false;
      void once();
    }
  };

  // History is forced off below: a watch loop re-runs on every save, and recording
  // those would bury real runs in `flow list`. Say so rather than surprising anyone.
  io.out(`${c.dim("watch mode — runs are not recorded to history")}\n`);
  await once();
  const watcher = watchProject(io.cwd, () => void once());
  await new Promise<void>((res) => {
    process.on("SIGINT", () => {
      watcher.close();
      io.out("\nstopped\n");
      res();
    });
  });
  return 0;
}

/** `flow backup <path>` — write a consistent snapshot of `.flowwright/state.db`
 *. Safe while a server is running. Restore by copying the file back. */
export async function backupCommand(io: Io, dest: string | undefined): Promise<number> {
  const c = makeColor(io.color);
  if (dest === undefined) {
    io.err(`${c.red("error:")} usage: flow backup <path>\n`);
    return 1;
  }
  const dbPath = resolve(io.cwd, ".flowwright", "state.db");
  if (!existsSync(dbPath)) {
    io.err(`${c.red("error:")} no ${c.dim(".flowwright/state.db")} here\n`);
    return 1;
  }
  const out = resolve(io.cwd, dest);
  const store = await openRunStore(dbPath).catch((e: unknown) => e as Error);
  if (store instanceof Error) {
    io.err(`${c.red("error:")} ${store.message}\n`);
    return 1;
  }
  try {
    store.backup(out);
    io.out(`${c.dim("backup:")} ${out}\n`);
  } catch (e) {
    io.err(`${c.red("error:")} backup failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    store.close();
  }
  return 0;
}

/** `flow clean` — purge local run history + logs under `.flowwright/`. The
 * content-addressed cache is kept by default (it's expensive to rebuild);
 * `--all` clears it too. */
export function cleanCommand(io: Io, all: boolean): number {
  const c = makeColor(io.color);
  const root = resolve(io.cwd, ".flowwright");
  if (!existsSync(root)) {
    io.out("nothing to clean — no .flowwright here\n");
    return 0;
  }
  const targets: Array<[string, string]> = all
    ? [[".flowwright", root]]
    : [
        [".flowwright/state.db", join(root, "state.db")],
        [".flowwright/runs", join(root, "runs")],
      ];
  let freed = 0;
  for (const [label, p] of targets) {
    if (!existsSync(p)) continue;
    freed += statSync(p).isDirectory() ? dirSize(p) : statSync(p).size;
    rmSync(p, { recursive: true, force: true });
    io.out(`${c.dim("removed")} ${label}\n`);
  }
  io.out(`${c.green("✓")} cleaned ${formatBytes(freed)}${all ? "" : c.dim(" — cache kept (use --all to clear it)")}\n`);
  return 0;
}

/** `flow doctor` — sanity-check the environment for running pipelines locally or
 * in CI. Reports per-check status and exits non-zero only on a hard problem. */
export async function doctorCommand(file: string, io: Io): Promise<number> {
  const c = makeColor(io.color);
  let ok = true;
  const pass = (m: string): void => io.out(`${c.green("✓")} ${m}\n`);
  const warn = (m: string): void => io.out(`${c.yellow("⚠")} ${m}\n`);
  const fail = (m: string): void => {
    ok = false;
    io.out(`${c.red("✗")} ${m}\n`);
  };

  io.out(`${c.bold("FlowWright doctor")}\n\n`);

  // Node + node:sqlite (run history).
  const sqlite = await import("node:sqlite").then(
    () => true,
    () => false,
  );
  if (sqlite) pass(`Node ${process.versions.node} — node:sqlite available (run history works)`);
  else warn(`Node ${process.versions.node} — node:sqlite unavailable; history re-execs with --experimental-sqlite (Node 24+ recommended)`);

  // Pipeline file.
  if (!existsSync(resolve(io.cwd, file))) {
    warn(`no ${file} here — scaffold one with \`flow init\``);
  } else {
    const plan = await loadPlan(file).catch((e: unknown) => e as Error);
    if (plan instanceof Error) {
      fail(`${file} failed to load: ${plan.message}`);
    } else {
      const v = validateExecutionPlan(plan);
      if (!v.ok) fail(`${file} is invalid (${v.errors.length} error${v.errors.length === 1 ? "" : "s"}) — run \`flow validate\``);
      else pass(`${file} loads and validates (${plan.stages.length} stage${plan.stages.length === 1 ? "" : "s"})`);
    }
  }

  // Docker (for container stages).
  if (isDockerAvailable()) pass("Docker available — container stages run isolated");
  else warn("Docker not found — container stages run on the host (or pass --no-docker)");

  // Git context.
  const git = detectGit(io.cwd);
  if (git.sha !== undefined) pass(`git: ${git.branch ?? "detached HEAD"}${git.tag !== undefined ? ` (${git.tag})` : ""} @ ${git.sha.slice(0, 7)}`);
  else warn("not a git repo — branch/commit context won't be recorded");

  // Local state dir is writable. doctor is a check — probe the parent when
  // .flowwright doesn't exist yet rather than creating it as a side effect.
  const dir = resolve(io.cwd, ".flowwright");
  const probeDir = existsSync(dir) ? dir : io.cwd;
  const probe = join(probeDir, ".flowwright-probe");
  try {
    writeFileSync(probe, "ok");
    pass(".flowwright is writable (run history + cache)");
  } catch {
    fail(".flowwright is not writable in this directory");
  } finally {
    rmSync(probe, { force: true });
  }

  io.out(`\n${ok ? c.green("✓ ready") : c.red("✗ issues found")}\n`);
  return ok ? 0 : 1;
}

/** Recursive byte size of a directory (best-effort; skips unreadable entries). */
function dirSize(path: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const p = join(path, entry.name);
      if (entry.isDirectory()) total += dirSize(p);
      else {
        try {
          total += statSync(p).size;
        } catch {
          /* gone */
        }
      }
    }
  } catch {
    /* missing/unreadable */
  }
  return total;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

export async function listCommand(io: Io): Promise<number> {
  const c = makeColor(io.color);
  const dbPath = resolve(io.cwd, ".flowwright", "state.db");
  if (!existsSync(dbPath)) {
    io.out("no runs yet — try `flow run`\n");
    return 0;
  }
  const store = await openRunStore(dbPath).catch((e: unknown) => e as Error);
  if (store instanceof Error) {
    io.err(`${c.red("error:")} ${store.message}\n`);
    return 1;
  }
  try {
    const runs = await store.listRuns(50);
    if (runs.length === 0) io.out("no runs yet — try `flow run`\n");
    else io.out(formatRunsTable(runs, c));
  } finally {
    store.close();
  }
  return 0;
}

export async function logsCommand(io: Io, runArg: string | undefined, stage: string | undefined): Promise<number> {
  const c = makeColor(io.color);
  const dbPath = resolve(io.cwd, ".flowwright", "state.db");
  if (!existsSync(dbPath)) {
    io.err("no runs yet\n");
    return 1;
  }
  const store = await openRunStore(dbPath).catch((e: unknown) => e as Error);
  if (store instanceof Error) {
    io.err(`${c.red("error:")} ${store.message}\n`);
    return 1;
  }
  try {
    const id = runArg !== undefined && runArg !== "latest" ? runArg : await store.latestRunId();
    if (id === null || id === undefined) {
      io.err("no runs yet\n");
      return 1;
    }
    const run = await store.getRun(id);
    if (run === null) {
      io.err(`run not found: ${id}\n`);
      return 1;
    }
    io.out(`\n${c.bold(run.pipeline)} ${c.dim(`· ${run.id} · ${run.status}`)}\n`);
    const logsDir = resolve(io.cwd, ".flowwright", "runs", run.id, "logs");
    for (const s of await store.getStages(run.id)) {
      // Match the id or the display name — `stage("Typecheck", {id:"typecheck"})`
      // makes either a reasonable thing to type.
      if (stage !== undefined && s.stageId !== stage && s.name !== stage) continue;
      io.out(`\n${stageSymbol(s.status, c)} ${c.bold(s.name)} ${c.dim(`(${s.status})`)}\n`);
      const file = join(logsDir, `${s.stageId}.log`);
      io.out(existsSync(file) ? readFileSync(file, "utf8") : c.dim("  (no output)\n"));
    }
  } finally {
    store.close();
  }
  return 0;
}

export async function explainCommand(file: string, io: Io): Promise<number> {
  const c = makeColor(io.color);
  const plan = await loadPlan(file).catch((e: unknown) => e as Error);
  if (plan instanceof Error) {
    io.err(`${c.red("error:")} ${plan.message}\n`);
    return 1;
  }

  // Validate before rendering anything. A cyclic plan still topo-sorts (the sort
  // falls back to source order), so explaining it would print a confident
  // execution order the runtime will never produce — and `--json` would pipe
  // unchecked IR downstream.
  const validation = validateExecutionPlan(plan);
  if (!validation.ok) {
    printErrors(validation.errors, io);
    return 1;
  }

  // The plan is already the JSON IR the runtime and workers consume — hand it over
  // as-is rather than inventing a second shape.
  if (io.json) {
    io.out(`${JSON.stringify(plan, null, 2)}\n`);
    return 0;
  }

  io.out(`\n${c.bold("Pipeline:")} ${plan.name}\n`);
  if ((plan.concurrency ?? 1) > 1) {
    io.out(`${c.dim(`concurrency: up to ${plan.concurrency} stages run in parallel over the needs DAG (ordering comes from needs)`)}\n`);
  }
  io.out("\n");
  for (const stage of topoSort(plan.stages)) {
    const needs = stage.needs.length > 0 ? c.dim(` ← ${stage.needs.join(", ")}`) : "";
    const when = whenLabel(stage.when);
    const container = stage.container !== undefined ? `  ${c.dim(`[${stage.container}]`)}` : "";
    io.out(`  ${c.cyan(stage.id)}${needs}${container}${when ? `  ${c.dim(when)}` : ""}\n`);
    if (stage.services && stage.services.length > 0) {
      io.out(`      ${c.dim(`⧉ services: ${stage.services.map((s) => `${s.name} (${s.image})`).join(", ")}`)}\n`);
    }
    for (const step of stage.steps) {
      const cmd = step.shell ? step.raw : step.cmd !== null ? step.cmd.join(" ") : `write ${step.write.path}`;
      io.out(`      ${c.dim(`$ ${cmd}`)}\n`);
    }
    if (stage.produces.length > 0) io.out(`      ${c.dim(`→ produces: ${stage.produces.join(", ")}`)}\n`);
    if (stage.stashes && stage.stashes.length > 0) {
      io.out(`      ${c.dim(`⇄ ${stage.stashes.map((s) => `${s.op} ${s.name}`).join(", ")}`)}\n`);
    }
    if (stage.cacheKeys.length > 0) {
      io.out(`      ${c.dim(`↺ ${stage.cacheKeys.map((k) => `${k.op} ${k.path}`).join(", ")}`)}\n`);
    }
    if (stage.continueOnError) io.out(`      ${c.dim("⚠ continueOnError: a failure here does not fail the run")}\n`);
  }
  if (plan.post !== undefined) {
    io.out(`\n  ${c.bold("post")} ${c.dim("(runs after the pipeline)")}\n`);
    for (const phase of ["always", "success", "failure"] as const) {
      const handler = plan.post[phase];
      if (handler === undefined) continue;
      io.out(`  ${c.cyan(phase)}\n`);
      for (const step of handler.steps) {
        const cmd = step.shell ? step.raw : step.cmd !== null ? step.cmd.join(" ") : `write ${step.write.path}`;
        io.out(`      ${c.dim(`$ ${cmd}`)}\n`);
      }
    }
  }
  io.out("\n");
  return 0;
}

export async function validateCommand(file: string, io: Io): Promise<number> {
  const c = makeColor(io.color);
  const plan = await loadPlan(file).catch((e: unknown) => e as Error);
  if (plan instanceof Error) {
    io.err(`${c.red("error:")} ${plan.message}\n`);
    return 1;
  }

  const validation = validateExecutionPlan(plan);
  if (validation.ok) {
    io.out(`${c.green("✓")} ${file} is valid ${c.dim(`(${validation.plan.stages.length} stages)`)}\n`);
    return 0;
  }
  printErrors(validation.errors, io);
  return 1;
}

export function initCommand(io: Io, plugins = false, file = "pipeline.ts"): number {
  const c = makeColor(io.color);
  const target = resolve(io.cwd, file);
  if (existsSync(target)) {
    io.err(`${c.yellow("!")} ${file} already exists\n`);
    return 1;
  }
  const detected = detectProject(io.cwd);
  const usePlugins = plugins && detected.hasPackageJson;
  writeFileSync(target, usePlugins ? scaffoldPluginPipeline(detected) : scaffoldPipeline(detected));

  io.out(`${c.green("✓")} created ${c.bold(file)}\n`);
  const summary = detected.scripts.length > 0 ? `${detected.packageManager} · ${detected.scripts.join(", ")}` : detected.packageManager;
  io.out(`  ${c.dim(`detected: ${summary}`)}\n`);
  if (plugins && !detected.hasPackageJson) io.err(`  ${c.yellow("!")} --plugins needs a Node project; wrote a plain pipeline instead\n`);
  if (usePlugins) io.out(`\n  install: ${c.cyan(`${detected.packageManager} add -D @flowwright/plugin-node`)}\n`);
  io.out(`\n  next: ${c.cyan(file === "pipeline.ts" ? "flow run" : `flow run -f ${file}`)}\n`);
  return 0;
}

// --- helpers ---------------------------------------------------------------

function printErrors(errors: readonly ValidationError[], io: Io): void {
  const c = makeColor(io.color);
  io.err(`${c.red("✖ invalid pipeline")} ${c.dim(`(${errors.length} ${errors.length === 1 ? "error" : "errors"})`)}\n`);
  for (const e of errors) {
    io.err(`  ${c.red("•")} ${e.path ? c.dim(`${e.path}: `) : ""}${e.message} ${c.dim(`[${e.code}]`)}\n`);
  }
}

function stageSymbol(status: string, c: Palette): string {
  return status === "success" ? c.green("✓") : status === "failed" ? c.red("✗") : status === "skipped" ? c.yellow("⊘") : c.yellow("•");
}

function colorStatus(status: string, c: Palette): string {
  const pad = status.padEnd(9);
  return status === "success" ? c.green(pad) : status === "failed" ? c.red(pad) : c.yellow(pad);
}

function formatRunsTable(runs: readonly RunRow[], c: Palette): string {
  let out = `${c.dim("RUN ID".padEnd(22) + "STATUS".padEnd(10) + "DURATION".padEnd(10) + "STARTED".padEnd(21) + "PIPELINE")}\n`;
  for (const r of runs) {
    const started = new Date(r.startedAt).toISOString().replace("T", " ").slice(0, 19);
    const dur = r.durationMs === null ? "—" : formatDuration(r.durationMs);
    out += `${r.id.padEnd(22)}${colorStatus(r.status, c)} ${dur.padEnd(10)}${started.padEnd(21)}${r.pipeline}\n`;
  }
  return out;
}

function whenLabel(when: WhenDescriptor): string {
  switch (when.kind) {
    case "always":
      return "";
    case "branch":
      return `when: branch=${when.equals}`;
    case "tag":
      return `when: tag~${when.matches}`;
    case "dynamic":
      return "when: dynamic";
  }
}
