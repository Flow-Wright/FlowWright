/**
 * Terminal renderer — a subscriber on the event stream that turns {@link ExecEvent}s
 * into human output: a header, live step output, per-stage ✓/✗ with timing, and a
 * failure footer naming the failing stage/command/exit code.
 */
import type { ExecEvent } from "@flowwright/core";
import { makeColor, formatDuration } from "./format.js";

export interface RenderIo {
  out: (s: string) => void;
  err: (s: string) => void;
  color: boolean;
}

export function createRenderer(io: RenderIo): (event: ExecEvent) => void {
  const c = makeColor(io.color);
  let lastDisplay = "";
  let failure: { stageId: string; display: string; exitCode: number | null } | null = null;

  return (e) => {
    switch (e.type) {
      case "run.started":
        io.out(`\n${c.bold("FlowWright")} ${c.dim("·")} ${e.plan.name}\n\n`);
        return;
      case "stage.started":
        io.out(`${c.cyan("▶")} ${c.bold(e.name)}\n`);
        return;
      case "step.started":
        lastDisplay = e.display;
        io.out(`  ${c.dim(`$ ${e.display}`)}\n`);
        return;
      case "step.output":
        (e.stream === "stderr" ? io.err : io.out)(e.chunk);
        return;
      case "cache.restored":
        io.out(`  ${c.dim(`↺ cache ${e.hit ? "hit" : "miss"}: ${e.path}`)}\n`);
        return;
      case "cache.saved":
        io.out(`  ${c.dim(`⤓ cache saved: ${e.path}`)}\n`);
        return;
      case "stash.saved":
        io.out(`  ${c.dim(`⇄ stashed: ${e.name}`)}\n`);
        return;
      case "stash.restored":
        io.out(`  ${c.dim(`⇄ unstashed ${e.hit ? "" : "(missing) "}${e.name}`)}\n`);
        return;
      case "step.finished":
        if (e.status === "failed") failure = { stageId: e.stageId, display: lastDisplay, exitCode: e.exitCode };
        return;
      case "stage.finished": {
        const sym = e.status === "success" ? c.green("✓") : e.status === "failed" ? c.red("✗") : c.yellow("•");
        const attempts = e.attempts > 1 ? c.dim(` (${e.attempts} attempts)`) : "";
        io.out(`${sym} ${e.stageId}  ${c.dim(formatDuration(e.durationMs))}${attempts}\n\n`);
        return;
      }
      case "stage.skipped":
        io.out(`${c.yellow("⊘")} ${e.stageId}  ${c.dim(`skipped (${e.reason})`)}\n\n`);
        return;
      case "run.finished":
        renderRunFinished(io, c, e, failure);
        return;
      default: {
        // Exhaustiveness: a new ExecEvent variant must be handled here, not dropped.
        const never: never = e;
        return never;
      }
    }
  };
}

/**
 * Grouped renderer for parallel runs: buffers each stage's output and prints it
 * as a clean block when the stage finishes, so concurrent output never interleaves.
 */
export function createGroupedRenderer(io: RenderIo): (event: ExecEvent) => void {
  const c = makeColor(io.color);
  const names = new Map<string, string>();
  const buffers = new Map<string, string[]>();
  const commands = new Map<string, string>();
  let failure: { stageId: string; display: string; exitCode: number | null } | null = null;

  const push = (stageId: string, s: string): void => {
    (buffers.get(stageId) ?? buffers.set(stageId, []).get(stageId)!).push(s);
  };

  return (e) => {
    switch (e.type) {
      case "run.started":
        io.out(`\n${c.bold("FlowWright")} ${c.dim("·")} ${e.plan.name} ${c.dim(`(parallel)`)}\n\n`);
        return;
      case "stage.started":
        names.set(e.stageId, e.name);
        buffers.set(e.stageId, []);
        return;
      case "step.started":
        commands.set(e.stageId, e.display);
        push(e.stageId, `  ${c.dim(`$ ${e.display}`)}\n`);
        return;
      case "step.output":
        push(e.stageId, e.chunk);
        return;
      case "cache.restored":
        push(e.stageId, `  ${c.dim(`↺ cache ${e.hit ? "hit" : "miss"}: ${e.path}`)}\n`);
        return;
      case "cache.saved":
        push(e.stageId, `  ${c.dim(`⤓ cache saved: ${e.path}`)}\n`);
        return;
      case "stash.saved":
        push(e.stageId, `  ${c.dim(`⇄ stashed: ${e.name}`)}\n`);
        return;
      case "stash.restored":
        push(e.stageId, `  ${c.dim(`⇄ unstashed ${e.hit ? "" : "(missing) "}${e.name}`)}\n`);
        return;
      case "step.finished":
        if (e.status === "failed") failure = { stageId: e.stageId, display: commands.get(e.stageId) ?? "", exitCode: e.exitCode };
        return;
      case "stage.finished": {
        const sym = e.status === "success" ? c.green("✓") : e.status === "failed" ? c.red("✗") : c.yellow("•");
        const attempts = e.attempts > 1 ? c.dim(` (${e.attempts} attempts)`) : "";
        io.out(`${sym} ${c.bold(names.get(e.stageId) ?? e.stageId)}  ${c.dim(formatDuration(e.durationMs))}${attempts}\n`);
        const body = (buffers.get(e.stageId) ?? []).join("");
        if (body.length > 0) io.out(body.endsWith("\n") ? body : `${body}\n`);
        io.out("\n");
        buffers.delete(e.stageId);
        return;
      }
      case "stage.skipped":
        io.out(`${c.yellow("⊘")} ${e.stageId}  ${c.dim(`skipped (${e.reason})`)}\n`);
        return;
      case "run.finished":
        renderRunFinished(io, c, e, failure);
        return;
      default: {
        // Exhaustiveness: a new ExecEvent variant must be handled here, not dropped.
        const never: never = e;
        return never;
      }
    }
  };
}

function renderRunFinished(
  io: RenderIo,
  c: ReturnType<typeof makeColor>,
  e: Extract<ExecEvent, { type: "run.finished" }>,
  failure: { stageId: string; display: string; exitCode: number | null } | null,
): void {
  const took = c.dim(`in ${formatDuration(e.durationMs)}`);
  if (e.status === "success") {
    io.out(`${c.green("✔ Run succeeded")} ${took}\n`);
  } else if (e.status === "cancelled") {
    io.out(`${c.yellow("■ Run cancelled")} ${took}\n`);
  } else {
    io.out(`${c.red("✖ Run failed")} ${took}\n`);
    if (failure) {
      io.out(
        `\n  ${c.dim("failed stage:")} ${failure.stageId}\n` +
          `  ${c.dim("command:")}      ${failure.display}\n` +
          `  ${c.dim("exit code:")}    ${failure.exitCode ?? "—"}\n`,
      );
    }
  }
}
