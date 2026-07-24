/**
 * Load a `pipeline.ts` into a serializable {@link ExecutionPlan} by running the
 * loader child (./load-child.ts) under tsx and parsing the IR it prints. Keeps
 * TypeScript-loading and arbitrary user code out of the CLI's own process.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExecutionPlan } from "@flowwright/core";
import { PLAN_MARKER } from "./load-marker.js";

const selfDir = dirname(fileURLToPath(import.meta.url));
// dist build → load-child.js; running from source (tests) → load-child.ts.
const childPath = existsSync(join(selfDir, "load-child.js"))
  ? join(selfDir, "load-child.js")
  : join(selfDir, "load-child.ts");
const localRequire = createRequire(import.meta.url);

export function loadPlan(file: string): Promise<ExecutionPlan> {
  const abs = resolve(file);
  if (!existsSync(abs)) return Promise.reject(new Error(`pipeline file not found: ${file}`));

  const tsxUrl = pathToFileURL(localRequire.resolve("tsx")).href;
  return new Promise<ExecutionPlan>((res, rej) => {
    execFile(
      process.execPath,
      ["--import", tsxUrl, childPath, abs],
      { maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const idx = stdout.indexOf(PLAN_MARKER);
        if (idx === -1) {
          rej(new Error(stderr.trim() || err?.message || "loader did not return a plan"));
          return;
        }
        try {
          res(JSON.parse(stdout.slice(idx + PLAN_MARKER.length)) as ExecutionPlan);
        } catch {
          rej(new Error("loader returned invalid plan JSON"));
        }
      },
    );
  });
}
