import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openRunStore, type ProjectRow, type RunStore } from "@flowwright/runtime";
import { createWorkerPool } from "../src/worker.js";

const coreDir = dirname(dirname(createRequire(import.meta.url).resolve("@flowwright/core")));

const PROVIDER_VALUE = "env-provider-secret-9z9z";

let work: string;
let store: RunStore;
let repo: string;

// The stage declares a credential whose value is NOT stored in FlowWright — it
// is resolved at run time from the env-reference provider. The stage requires
// TOKEN to be set; it echoes it (redaction masks the resolved value).
const PIPELINE = `import { pipeline, stage, sh } from "@flowwright/core";
export default pipeline({ name: "prov", stages: [
  stage("Publish", { credentials: [{ id: "ext-token", env: "TOKEN" }], run: async () => {
    await sh([process.execPath, "-e", "if(!process.env.TOKEN)process.exit(3); process.stdout.write('token='+process.env.TOKEN+'\\\\n')"]);
  }}),
] });
`;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-prov-"));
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
  return { id: "proj-1", workspaceId: "ws-default", slug: "p", name: "prov", repo, branch: null, file: "pipeline.ts", setup: `mkdir -p node_modules/@flowwright && ln -s ${coreDir} node_modules/@flowwright/core`, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("provider-backed credential end-to-end", () => {
  it("resolves an env-provider credential at run time without storing the value", async () => {
    store.addProject(project());
    // Provider-backed: value_enc is NULL — nothing is stored in FlowWright.
    store.createCredential({
      id: "cred-ext",
      name: "ext-token",
      type: "secretText",
      scopeKind: "project",
      scopeRef: "proj-1",
      provider: "env",
      providerRef: "CI_EXTERNAL_TOKEN",
      valueEnc: null,
      createdAt: 1,
    });
    expect((await store.getCredential("cred-ext"))?.valueEnc).toBeNull();
    store.enqueueRun({ id: "r1", pipeline: "prov", projectId: "proj-1", queuedAt: 1 });

    // The worker resolves the env reference from its own environment. No FW_SECRET_KEY needed.
    const pool = createWorkerPool({ store, logsRoot: join(work, "runs"), concurrency: 1, pollMs: 10, workerId: "w", env: { CI_EXTERNAL_TOKEN: PROVIDER_VALUE } });
    pool.start();
    await waitFor(async () => (await store.getRun("r1"))?.status === "success" || (await store.getRun("r1"))?.status === "failed");
    await pool.stop();

    expect((await store.getRun("r1"))?.status).toBe("success");

    // Redacted in output, absent from every sink.
    const outputs = (await store.getRunEvents("r1")).filter((e) => e.type === "step.output").map((e) => (e.payload as { chunk?: string }).chunk ?? "").join("");
    expect(outputs).toContain("token=***");
    const events = JSON.stringify(await store.getRunEvents("r1"));
    const audit = JSON.stringify(await store.listAudit());
    expect(events).not.toContain(PROVIDER_VALUE);
    expect(audit).not.toContain(PROVIDER_VALUE);

    // The use audit records the provider (env), not the value.
    const use = (await store.listAudit()).find((a) => a.action === "credential.use");
    expect((use?.details as { provider?: string })?.provider).toBe("env");
  });
});
