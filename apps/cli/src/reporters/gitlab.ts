/**
 * GitLab CI reporter: emits escape-delimited section markers around each stage so
 * the job log groups per stage.
 */
import type { ExecEvent } from "@flowwright/core";

export interface GitlabReporterIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Clock for section timestamps (unix ms); default Date.now. */
  now?: () => number;
}

const ESC = "\x1b[0K";

export function createGitlabReporter(io: GitlabReporterIo): (event: ExecEvent) => void {
  const now = io.now ?? Date.now;
  const ts = (): number => Math.floor(now() / 1000);

  return (e) => {
    switch (e.type) {
      case "run.started":
        io.out(`FlowWright · ${e.plan.name}\n`);
        return;
      case "stage.started":
        io.out(`section_start:${ts()}:${e.stageId}\r${ESC}${e.name}\n`);
        return;
      case "step.started":
        io.out(`$ ${e.display}\n`);
        return;
      case "step.output":
        (e.stream === "stderr" ? io.err : io.out)(e.chunk);
        return;
      case "cache.restored":
        io.out(`cache ${e.hit ? "hit" : "miss"}: ${e.path}\n`);
        return;
      case "stage.finished":
        io.out(`section_end:${ts()}:${e.stageId}\r${ESC}\n`);
        io.out(`${e.status === "success" ? "✓" : e.status === "failed" ? "✗" : "•"} ${e.stageId}\n`);
        return;
      case "stage.skipped":
        io.out(`⊘ ${e.stageId} (skipped: ${e.reason})\n`);
        return;
      case "run.finished":
        io.out(`${e.status}\n`);
        return;
      default:
        return;
    }
  };
}
