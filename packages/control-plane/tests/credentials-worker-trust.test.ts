import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { openRunStore, type ProjectRow, type RunStore } from "@flowwright/runtime";
import { createWorkerPool } from "../src/worker.js";
import { hashToken } from "../src/auth.js";
import { encryptSecret } from "../src/secrets.js";

const coreDir = dirname(dirname(createRequire(import.meta.url).resolve("@flowwright/core")));

let work: string;
let store: RunStore;
let repo: string;

const PIPELINE = `import { pipeline, stage, sh } from "@flowwright/core";
export default pipeline({ name: "trust", stages: [
  stage("Deploy", { credentials: [{ id: "prod-key", env: "TOKEN" }], run: async () => {
    await sh([process.execPath, "-e", "if(!process.env.TOKEN)process.exit(3); process.stdout.write('ok\\\\n')"]);
  }}),
] });
`;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-trust-"));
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
  return { id: "proj-1", workspaceId: "ws-default", slug: "p", name: "trust", repo, branch: null, file: "pipeline.ts", setup: `mkdir -p node_modules/@flowwright && ln -s ${coreDir} node_modules/@flowwright/core`, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Run once on a worker that self-asserts `labels`, optionally enrolled as a
 * server-trusted identity granting `identity.trustedLabels`. */
async function runOnce(runId: string, labels: string[], identity?: { name: string; token: string; trustedLabels?: string[] }): Promise<void> {
  // Enroll only when trustedLabels is given; otherwise present an existing
  // (e.g. pre-revoked) identity's token without re-provisioning it.
  if (identity?.trustedLabels !== undefined) {
    store.upsertWorkerIdentity({ name: identity.name, tokenHash: hashToken(identity.token), trustedLabels: identity.trustedLabels, createdAt: 1 });
  }
  store.enqueueRun({ id: runId, pipeline: "trust", projectId: "proj-1", queuedAt: 1 });
  const pool = createWorkerPool({
    store,
    logsRoot: join(work, "runs"),
    concurrency: 1,
    pollMs: 10,
    secretKey: key,
    workerId: `w-${runId}`,
    labels,
    ...(identity !== undefined ? { identity: { name: identity.name, token: identity.token } } : {}),
  });
  pool.start();
  await waitFor(async () => (await store.getRun(runId))?.status === "success" || (await store.getRun(runId))?.status === "failed");
  await pool.stop();
}

const key = randomBytes(32);

describe("worker-label-gated credential access", () => {
  beforeEach(() => {
    store.addProject(project());
    store.createCredential({
      id: "cred-prod",
      name: "prod-key",
      type: "secretText",
      scopeKind: "project",
      scopeRef: "proj-1",
      provider: "builtin",
      valueEnc: encryptSecret(key, "prod-secret"),
      allowedWorkerLabels: ["prod"],
      createdAt: 1,
    });
  });

  it("a worker WITHOUT the required label is denied (fail closed)", async () => {
    await runOnce("r-deny", ["staging", "linux"]);
    expect((await store.getRun("r-deny"))?.status).toBe("failed");
    const failed = (await store.listAudit()).find((a) => a.action === "credential.resolve_failed");
    expect((failed?.details as { reason?: string })?.reason).toBe("worker_not_trusted");
    // Scoped to the project's workspace, or it never reaches that workspace's
    // activity page — the one place the docs send people to find this reason.
    expect(failed?.workspaceId).toBe("ws-default");
  });

  it("a worker that SELF-ASSERTS the label but isn't server-trusted is denied", async () => {
    // The worker claims `prod` in its own config, but presents no enrollment
    // token — self-asserted labels never satisfy a label-gated credential.
    await runOnce("r-self", ["prod", "linux"]);
    expect((await store.getRun("r-self"))?.status).toBe("failed");
    const failed = (await store.listAudit()).find((a) => a.action === "credential.resolve_failed");
    expect((failed?.details as { reason?: string })?.reason).toBe("worker_not_trusted");
  });

  it("a SERVER-TRUSTED worker granted the label resolves the credential", async () => {
    await runOnce("r-allow", ["linux"], { name: "deployer", token: "enroll-tok", trustedLabels: ["prod"] });
    expect((await store.getRun("r-allow"))?.status).toBe("success");
    const use = (await store.listAudit()).find((a) => a.action === "credential.use");
    expect(use?.target).toBe("cred-prod");
    expect(use?.workspaceId).toBe("ws-default");
    // No value leak.
    expect(JSON.stringify(await store.getRunEvents("r-allow"))).not.toContain("prod-secret");
  });

  it("a trusted worker whose token was REVOKED loses access", async () => {
    store.upsertWorkerIdentity({ name: "deployer", tokenHash: hashToken("enroll-tok"), trustedLabels: ["prod"], createdAt: 1 });
    store.setWorkerIdentityRevoked("deployer", true);
    await runOnce("r-revoked", ["linux"], { name: "deployer", token: "enroll-tok" });
    expect((await store.getRun("r-revoked"))?.status).toBe("failed");
    const failed = (await store.listAudit()).find((a) => a.action === "credential.resolve_failed");
    expect((failed?.details as { reason?: string })?.reason).toBe("worker_not_trusted");
  });
});
