import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { openRunStore, type ProjectRow, type RunStore } from "@flowwright/runtime";
import { createWorkerPool } from "../src/worker.js";
import { encryptSecret } from "../src/secrets.js";

const coreDir = dirname(dirname(createRequire(import.meta.url).resolve("@flowwright/core")));

const SECRET = "S3CRET-cred-value-zzz";

let work: string;
let store: RunStore;
let repo: string;

// `Publish` REQUIRES the declared credential (exits non-zero without TOKEN) and
// echoes it. `After` must NOT see TOKEN — it prints only whether it is set.
// The command never embeds the secret literal (that would be the author leaking
// it into their own source). Publish requires TOKEN to be set and echoes it —
// redaction must mask the resolved value to `***`, which proves it equals SECRET
// (the only value the redactor knows). After must not see TOKEN at all.
const PIPELINE = `import { pipeline, stage, sh } from "@flowwright/core";
export default pipeline({ name: "cred", stages: [
  stage("Publish", { credentials: [{ id: "app-token", env: "TOKEN" }], run: async () => {
    await sh([process.execPath, "-e", "if(!process.env.TOKEN)process.exit(3); process.stdout.write('token='+process.env.TOKEN+'\\\\n')"]);
  }}),
  stage("After", { needs: ["publish"], run: async () => {
    await sh([process.execPath, "-e", "process.stdout.write('after TOKEN='+(process.env.TOKEN?'SET':'unset')+'\\\\n')"]);
  }}),
] });
`;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-cred-"));
  store = await openRunStore(join(work, "state.db"));
  repo = join(work, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "pipeline.ts"), PIPELINE);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: repo });
});

afterEach(async () => {
  store.close();
  await rm(work, { recursive: true, force: true });
});

function project(): ProjectRow {
  return {
    id: "proj-1",
    workspaceId: "ws-default", slug: "cred", name: "cred",
    repo,
    branch: null,
    file: "pipeline.ts",
    setup: `mkdir -p node_modules/@flowwright && ln -s ${coreDir} node_modules/@flowwright/core`,
    schedule: null,
    archived: false,
    createdAt: 0,
    requiredLabels: [],
  requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [],
  };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Read and concatenate every file under a directory (for the no-leak sweep). */
async function readAllFiles(dir: string): Promise<string> {
  let out = "";
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out += await readAllFiles(p);
    else out += await readFile(p, "utf8").catch(() => "");
  }
  return out;
}

describe("stage credential resolution end-to-end", () => {
  it("resolves only the declared credential, isolates siblings, and never leaks the value", async () => {
    const key = randomBytes(32);
    store.addProject(project());
    store.createCredential({
      id: "cred-app",
      name: "app-token",
      type: "secretText",
      scopeKind: "project",
      scopeRef: "proj-1",
      valueEnc: encryptSecret(key, SECRET),
      createdAt: 1,
    });
    store.enqueueRun({ id: "r1", pipeline: "cred", projectId: "proj-1", queuedAt: 1 });

    const logsRoot = join(work, "runs");
    const pool = createWorkerPool({ store, logsRoot, concurrency: 1, pollMs: 10, secretKey: key, workerId: "w" });
    pool.start();
    await waitFor(async () => (await store.getRun("r1"))?.status === "success" || (await store.getRun("r1"))?.status === "failed");
    await pool.stop();

    // The declaring stage required TOKEN to succeed → resolution + injection worked.
    expect((await store.getRun("r1"))?.status).toBe("success");

    const outputs = (await store
      .getRunEvents("r1"))
      .filter((e) => e.type === "step.output")
      .map((e) => (e.payload as { chunk?: string }).chunk ?? "")
      .join("");
    // Publish stage masked the value; the After stage never saw TOKEN.
    expect(outputs).toContain("token=***");
    expect(outputs).toContain("after TOKEN=unset");

    // No-leak sweep: the value appears in NONE of the sinks.
    const storedPlan = (await store.getRunPlan("r1")) ?? "";
    const events = JSON.stringify(await store.getRunEvents("r1"));
    const logs = await readAllFiles(logsRoot);
    const audit = JSON.stringify(await store.listAudit());
    for (const [label, blob] of [
      ["stored IR", storedPlan],
      ["run events", events],
      ["on-disk logs", logs],
      ["audit", audit],
    ] as const) {
      expect(blob, `${label} must not contain the secret value`).not.toContain(SECRET);
    }
    // The IR (embedded in the run.started event for a project run) carries the
    // reference and binding hint — but, as asserted above, never the value.
    expect(events).toContain("app-token");
    expect(events).toContain('"binding":{"kind":"env","name":"TOKEN"}');

    // A non-sensitive credential.use audit was recorded for the declaring stage.
    const use = (await store.listAudit()).find((a) => a.action === "credential.use");
    expect(use).toBeDefined();
    expect(use?.target).toBe("cred-app");
  });

  it("fails closed when a declared credential is missing, recording credential.resolve_failed", async () => {
    const key = randomBytes(32);
    store.addProject(project());
    // No credential created → resolution must fail closed.
    store.enqueueRun({ id: "r2", pipeline: "cred", projectId: "proj-1", queuedAt: 1 });

    const pool = createWorkerPool({ store, logsRoot: join(work, "runs"), concurrency: 1, pollMs: 10, secretKey: key, workerId: "w" });
    pool.start();
    await waitFor(async () => (await store.getRun("r2"))?.status === "success" || (await store.getRun("r2"))?.status === "failed");
    await pool.stop();

    expect((await store.getRun("r2"))?.status).toBe("failed");
    const failed = (await store.listAudit()).find((a) => a.action === "credential.resolve_failed");
    expect(failed).toBeDefined();
  });
});
