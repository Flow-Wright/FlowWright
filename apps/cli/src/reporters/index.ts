/**
 * Reporter selection: pick a console reporter (auto-detected from the CI provider
 * unless overridden) and optionally add a JUnit file reporter. All selected
 * reporters subscribe to the same event stream.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExecEvent } from "@flowwright/core";
import { createRenderer, createGroupedRenderer } from "../render.js";
import { detectProvider } from "../env.js";
import type { Io } from "../io.js";
import { createGithubReporter } from "./github.js";
import { createGitlabReporter } from "./gitlab.js";
import { createJunitReporter } from "./junit.js";

export type ReporterKind = "pretty" | "ci" | "github" | "gitlab" | "json";

export interface RunFlags {
  reporter?: ReporterKind;
  junit?: string;
  noHistory?: boolean;
  noDocker?: boolean;
  concurrency?: number;
  watch?: boolean;
}

export const REPORTER_KINDS: readonly ReporterKind[] = ["pretty", "ci", "github", "gitlab", "json"];

export function isReporterKind(v: string | undefined): v is ReporterKind {
  return v !== undefined && (REPORTER_KINDS as readonly string[]).includes(v);
}

export function selectKind(io: Io, flags: RunFlags): ReporterKind {
  if (flags.reporter) return flags.reporter;
  if (io.json) return "json";
  const provider = detectProvider(io.env);
  return provider === "github" ? "github" : provider === "gitlab" ? "gitlab" : provider === "ci" ? "ci" : "pretty";
}

/** Build the combined event sink the run will emit to. */
export function buildEmit(io: Io, flags: RunFlags): (event: ExecEvent) => void {
  const grouped = (flags.concurrency ?? 1) > 1;
  const handlers: Array<(e: ExecEvent) => void> = [makeConsole(selectKind(io, flags), io, grouped)];
  if (flags.junit !== undefined) {
    const path = flags.junit;
    handlers.push(
      createJunitReporter((xml) => {
        // A reporter must never fail a green run. mkdir removes the usual cause (the
        // report path points into a directory the build hasn't created yet); the catch
        // covers the rest, matching how cache and stash write failures are swallowed.
        try {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, xml);
        } catch (e) {
          io.err(`warning: could not write ${path}: ${e instanceof Error ? e.message : String(e)}\n`);
        }
      }),
    );
  }
  return (e) => {
    for (const h of handlers) h(e);
  };
}

function makeConsole(kind: ReporterKind, io: Io, grouped: boolean): (e: ExecEvent) => void {
  const terminal = (color: boolean) =>
    grouped ? createGroupedRenderer({ out: io.out, err: io.err, color }) : createRenderer({ out: io.out, err: io.err, color });
  switch (kind) {
    case "json":
      return (e) => io.out(`${JSON.stringify(e)}\n`);
    case "github":
      return createGithubReporter({ out: io.out, err: io.err, writeSummary: ghaSummary(io), grouped });
    case "gitlab":
      return createGitlabReporter({ out: io.out, err: io.err, grouped });
    case "ci":
      return terminal(false);
    case "pretty":
      return terminal(io.color);
  }
}

function ghaSummary(io: Io): (md: string) => void {
  return (md) => {
    const path = io.env.GITHUB_STEP_SUMMARY;
    // Empty counts as unset: a job that blanks the variable to mute another tool's
    // summary was silently getting an ENOENT here.
    if (path === undefined || path === "") return;
    try {
      appendFileSync(path, md);
    } catch (e) {
      // Best-effort, but say so — a missing summary with no explanation reads as a bug.
      io.err(`warning: job summary not written: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  };
}
