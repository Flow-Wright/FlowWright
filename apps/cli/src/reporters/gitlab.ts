/**
 * GitLab CI reporter: emits escape-delimited section markers around each stage so the
 * job log collapses per stage.
 *
 * Under `-j > 1` the stage is buffered and the section emitted whole when it finishes —
 * overlapping sections are undefined behaviour in GitLab. The original start timestamp
 * is replayed so GitLab's computed section duration stays right.
 */
import type { ExecEvent } from "@flowwright/core";
import { formatDuration } from "../format.js";

export interface GitlabReporterIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Clock for section timestamps (unix ms); default Date.now. Injected by tests. */
  now?: () => number;
  /** Buffer each stage and flush it as one section. Set when concurrency > 1. */
  grouped?: boolean;
}

const ESC = "\x1b[0K";

/** GitLab section names accept only `[A-Za-z0-9_.-]`. */
function sectionId(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, "_");
}

export function createGitlabReporter(io: GitlabReporterIo): (event: ExecEvent) => void {
  const now = io.now ?? Date.now;
  const grouped = io.grouped === true;
  const ts = (): number => Math.floor(now() / 1000);

  const starts = new Map<string, number>();
  const exits = new Map<string, number | null>();
  const buffers = new Map<string, string[]>();

  const push = (stageId: string | undefined, s: string, stream: "out" | "err" = "out"): void => {
    if (grouped && stageId !== undefined) {
      const buf = buffers.get(stageId);
      if (buf) {
        buf.push(s);
        return;
      }
    }
    (stream === "err" ? io.err : io.out)(s);
  };

  const openSection = (stageId: string, name: string, at: number): void => {
    io.out(`section_start:${at}:${sectionId(stageId)}[collapsed=true]\r${ESC}${name}\n`);
  };

  return (e) => {
    switch (e.type) {
      case "run.started":
        io.out(`FlowWright · ${e.plan.name}\n`);
        return;
      case "stage.started":
        starts.set(e.stageId, ts());
        if (grouped) buffers.set(e.stageId, []);
        else openSection(e.stageId, e.name, ts());
        return;
      case "step.started":
        push(e.stageId, `$ ${e.display}\n`);
        return;
      case "step.output":
        push(e.stageId, e.chunk, e.stream === "stderr" ? "err" : "out");
        return;
      case "cache.restored":
        push(e.stageId, `cache ${e.hit ? "hit" : "miss"}: ${e.path}\n`);
        return;
      case "cache.saved":
        push(e.stageId, `cache saved: ${e.path}\n`);
        return;
      case "stash.saved":
        push(e.stageId, `stash saved: ${e.name}\n`);
        return;
      case "stash.restored":
        push(e.stageId, `stash ${e.hit ? "restored" : "missing"}: ${e.name}\n`);
        return;
      case "step.finished":
        if (e.status === "failed") exits.set(e.stageId, e.exitCode);
        return;
      case "stage.finished": {
        if (grouped) {
          const buf = buffers.get(e.stageId) ?? [];
          buffers.delete(e.stageId);
          openSection(e.stageId, e.stageId, starts.get(e.stageId) ?? ts());
          for (const chunk of buf) io.out(chunk);
        }
        io.out(`section_end:${ts()}:${sectionId(e.stageId)}\r${ESC}\n`);
        const sym = e.status === "success" ? "✓" : e.status === "failed" ? "✗" : "•";
        const exit = exits.get(e.stageId);
        const detail = e.status === "failed" ? ` (exit ${exit ?? "?"})` : "";
        io.out(`${sym} ${e.stageId}  ${formatDuration(e.durationMs)}${detail}\n`);
        starts.delete(e.stageId);
        exits.delete(e.stageId);
        return;
      }
      case "stage.skipped":
        io.out(`⊘ ${e.stageId} (skipped: ${e.reason})\n`);
        return;
      case "run.finished":
        io.out(`${e.status} in ${formatDuration(e.durationMs)}\n`);
        return;
      default: {
        // Exhaustiveness: a new ExecEvent variant must be handled here, not dropped.
        const never: never = e;
        return never;
      }
    }
  };
}
