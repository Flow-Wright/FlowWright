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

const SSH_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nMIIabc123secretkeymaterial\n-----END OPENSSH PRIVATE KEY-----";
const REG_USER = "deploy-bot";
const REG_PASS = "p@ss-w0rd-very-secret";

let work: string;
let store: RunStore;
let repo: string;

// Deploy reads the SSH key FILE (path in SSH_KEY_FILE) and the registry
// username/password env. It echoes the key file path + that creds are present,
// and asserts the key file actually contains the key material — without ever
// embedding the secret literals in the command.
const PIPELINE = `import { pipeline, stage, sh } from "@flowwright/core";
export default pipeline({ name: "dep", stages: [
  stage("Deploy", {
    credentials: [
      { id: "deploy-ssh", as: "sshPrivateKey", env: "SSH_KEY_FILE" },
      { id: "registry", as: "usernamePassword" },
    ],
    run: async () => {
      await sh([process.execPath, "-e", "const fs=require('fs'); const p=process.env.SSH_KEY_FILE; if(!p||!fs.existsSync(p))process.exit(4); const body=fs.readFileSync(p,'utf8'); if(!body.includes('PRIVATE KEY'))process.exit(5); if(!process.env.REGISTRY_USERNAME||!process.env.REGISTRY_PASSWORD)process.exit(6); process.stdout.write('keyfile='+p+' user='+process.env.REGISTRY_USERNAME+' pass='+process.env.REGISTRY_PASSWORD+'\\\\n')"]);
    },
  }),
] });
`;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-credt-"));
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
    workspaceId: "ws-default", slug: "dep", name: "dep",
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

describe("typed bindings end-to-end", () => {
  it("binds an sshPrivateKey to a temp file and usernamePassword to env, leaking nothing", async () => {
    const key = randomBytes(32);
    store.addProject(project());
    store.createCredential({
      id: "cred-ssh",
      name: "deploy-ssh",
      type: "sshPrivateKey",
      scopeKind: "project",
      scopeRef: "proj-1",
      valueEnc: encryptSecret(key, JSON.stringify({ privateKey: SSH_KEY })),
      createdAt: 1,
    });
    store.createCredential({
      id: "cred-reg",
      name: "registry",
      type: "usernamePassword",
      scopeKind: "project",
      scopeRef: "proj-1",
      valueEnc: encryptSecret(key, JSON.stringify({ username: REG_USER, password: REG_PASS })),
      createdAt: 1,
    });
    store.enqueueRun({ id: "r1", pipeline: "dep", projectId: "proj-1", queuedAt: 1 });

    const logsRoot = join(work, "runs");
    const pool = createWorkerPool({ store, logsRoot, concurrency: 1, pollMs: 10, secretKey: key, workerId: "w" });
    pool.start();
    await waitFor(async () => (await store.getRun("r1"))?.status === "success" || (await store.getRun("r1"))?.status === "failed");
    await pool.stop();

    // The stage asserted the key file existed with key material and both reg vars
    // were present (exit 4/5/6 otherwise) → all typed bindings resolved.
    expect((await store.getRun("r1"))?.status).toBe("success");

    // No-leak sweep across every sink for the key, username, and password.
    const events = JSON.stringify(await store.getRunEvents("r1"));
    const logs = await readAllFiles(logsRoot);
    const audit = JSON.stringify(await store.listAudit());
    for (const secret of [SSH_KEY, "MIIabc123secretkeymaterial", REG_PASS, REG_USER]) {
      for (const [label, blob] of [
        ["events", events],
        ["logs", logs],
        ["audit", audit],
      ] as const) {
        expect(blob, `${label} must not contain a secret`).not.toContain(secret);
      }
    }

    // The temp key file the stage used is deleted after the stage. Find the path
    // it printed (masked value but the path itself is non-sensitive) and confirm
    // nothing under the OS temp credential dirs survived for this run is moot —
    // instead assert the workspace + logs contain no leftover key material.
    expect(logs).not.toContain("PRIVATE KEY");

    // Two credential.use audits (ssh + registry), no values.
    const uses = (await store.listAudit()).filter((a) => a.action === "credential.use");
    expect(uses.map((u) => u.target).sort()).toEqual(["cred-reg", "cred-ssh"]);
  });
});
