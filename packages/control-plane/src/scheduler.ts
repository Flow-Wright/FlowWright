/**
 * Cron scheduler. Once a minute it asks every project with a `schedule` whether
 * it's due now (see {@link matchCron}) and fires `trigger` for the matches. A
 * per-project "last fired minute" guard makes a tick idempotent within the same
 * minute, so a slightly-early/late timer never double-runs a project.
 *
 * `tick(date)` is pure-ish and injectable, so tests drive it with fixed dates
 * instead of waiting on the clock.
 */
import type { ProjectRow, RunStore } from "@flowwright/runtime";
import { matchCron } from "./cron.js";

export interface SchedulerOptions {
  store: RunStore;
  /** Fired (fire-and-forget) when a scheduled project is due. */
  trigger: (project: ProjectRow) => void;
  /** Optional log sink for "scheduled run" notices. */
  log?: (line: string) => void;
}

export interface Scheduler {
  /** Evaluate all schedules against `date` and fire due projects. */
  tick(date: Date): Promise<void>;
  /** Begin ticking once a minute (unref'd so it never blocks shutdown). */
  start(): void;
  stop(): void;
}

export function createScheduler(opts: SchedulerOptions): Scheduler {
  const lastFiredMinute = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined;

  async function tick(date: Date): Promise<void> {
    const minute = Math.floor(date.getTime() / 60_000);
    const executableWorkspaces = new Set((await opts.store.listWorkspaces()).filter((w) => !w.archived).map((w) => w.id));
    for (const project of await opts.store.listProjects()) {
      if (project.schedule === null || project.archived || !executableWorkspaces.has(project.workspaceId)) continue;
      let due = false;
      try {
        due = matchCron(project.schedule, date);
      } catch {
        due = false; // malformed schedule: skip rather than crash the loop
      }
      if (!due || lastFiredMinute.get(project.id) === minute) continue;
      lastFiredMinute.set(project.id, minute);
      opts.log?.(`scheduled run: ${project.name} (${project.schedule})`);
      opts.trigger(project);
    }
  }

  return {
    tick,
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => void tick(new Date()), 60_000);
      timer.unref?.();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
