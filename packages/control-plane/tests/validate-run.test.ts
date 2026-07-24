import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openRunStore, type ProjectRow, type RunStore } from "@flowwright/runtime";
import { createWorkerPool } from "../src/worker.js";

const coreDir = dirname(dirname(createRequire(import.meta.url).resolve("@flowwright/core")));

// A stage that would FAIL the run if it ever executed. A validation (dry-run)
// stops after the recording pass, so this stage never runs — proving the
// short-circuit.
const FAILING_PIPELINE = `import { pipeline, stage, sh } from "@flowwright/core";
export default pipeline({ name: "val", stages: [
  stage("Boom", { run: async () => { await sh([process.execPath, "-e", "process.exit(1)"]); } }),
] });
`;

// Fails to load into a valid plan (no default pipeline export) → validation fails.
const BROKEN_PIPELINE = `export default "not a pipeline";`;

let work: string;
let store: RunStore;
let repo: string;

async function initRepo(contents: string): Promise<void> {
  await writeFile(join(repo, "pipeline.ts"), contents);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: repo });
}

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-val-"));
  store = await openRunStore(join(work, "state.db"));
  repo = join(work, "repo");
  await mkdir(repo, { recursive: true });
});

afterEach(async () => {
  store.close();
  await rm(work, { recursive: true, force: true });
});

function project(): ProjectRow {
  return { id: "proj-1", workspaceId: "ws-default", slug: "p", name: "val", repo, branch: null, file: "pipeline.ts", setup: `mkdir -p node_modules/@flowwright && ln -s ${coreDir} node_modules/@flowwright/core`, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function runOnce(): Promise<void> {
  const pool = createWorkerPool({ store, logsRoot: join(work, "runs"), concurrency: 1, pollMs: 10, workerId: "w" });
  pool.start();
  await waitFor(async () => { const s = (await store.getRun("r1"))?.status; return s === "success" || s === "failed"; });
  await pool.stop();
}

describe("clone-and-dry-run validate", () => {
  it("passes and never executes a stage that would fail a real run", async () => {
    store.addProject(project());
    await initRepo(FAILING_PIPELINE);
    store.enqueueRun({ id: "r1", pipeline: "val", projectId: "proj-1", queuedAt: 1, kind: "validation" });

    // the kind survives the enqueue→claim round trip
    expect((await store.getRun("r1"))?.kind).toBe("validation");

    await runOnce();

    expect((await store.getRun("r1"))?.status).toBe("success");
    // No stage ever started — the failing stage was never run.
    const events = await store.getRunEvents("r1");
    expect(events.some((e) => e.type === "stage.started")).toBe(false);
    expect(events.some((e) => e.type === "run.finished")).toBe(true);
  });

  it("fails when the pipeline does not load into a valid plan", async () => {
    store.addProject(project());
    await initRepo(BROKEN_PIPELINE);
    store.enqueueRun({ id: "r1", pipeline: "val", projectId: "proj-1", queuedAt: 1, kind: "validation" });

    await runOnce();

    expect((await store.getRun("r1"))?.status).toBe("failed");
  });
});
