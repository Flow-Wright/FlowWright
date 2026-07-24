import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openRunStore, type ProjectRow, type RunStore } from "@flowwright/runtime";
import { runProject } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

// Resolve the built @flowwright/core (its package dir) so a checked-out repo can
// `import` it offline: resolve("@flowwright/core") → …/core/dist/index.js → …/core.
const coreDir = dirname(dirname(createRequire(import.meta.url).resolve("@flowwright/core")));

let work: string;
let store: RunStore;
let repo: string;
let srv: TestServer | undefined;

const PIPELINE = `import { pipeline, stage, sh } from "@flowwright/core";
export default pipeline({ name: "proj-app", stages: [
  stage("Build", async () => { await sh([process.execPath, "-e", "process.stdout.write('project-ran')"]); }),
] });
`;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-proj-"));
  store = await openRunStore(join(work, "state.db"));
  repo = join(work, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "pipeline.ts"), PIPELINE);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: repo });
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const startedAt = Date.now();
  while (!(await cond())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function project(over: Partial<ProjectRow> = {}): ProjectRow {
  return {
    id: "proj-1",
    workspaceId: "ws-default", name: "app",
    repo,
    branch: null,
    file: "pipeline.ts",
    // setup symlinks @flowwright/core into the checkout so its pipeline.ts resolves.
    setup: `mkdir -p node_modules/@flowwright && ln -s ${coreDir} node_modules/@flowwright/core`,
    schedule: null,
    archived: false,
    createdAt: 0,
    requiredLabels: [],
    requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [],
    ...over,
    slug: over.slug ?? (over.id ?? "proj-1"),
  };
}

describe("runProject", () => {
  it("clones, sets up, loads the pipeline, runs it, and records it under the project", async () => {
    const p = project();
    store.addProject(p);
    const types: string[] = [];
    const result = await runProject(p, { store, logsRoot: join(work, "runs"), genId: () => "r1", emit: (e) => types.push(e.type) });

    expect(result).toMatchObject({ runId: "r1", status: "success", exitCode: 0 });
    expect(types).toContain("step.output");

    // the repo's command actually ran on the server (not an empty/dynamic stage)
    const log = await readFile(join(work, "runs", "r1", "logs", "build.log"), "utf8");
    expect(log).toContain("project-ran");

    const runs = (await store.listProjectRuns("proj-1"));
    expect(runs.map((r) => r.id)).toContain("r1");
    expect(runs[0]?.projectId).toBe("proj-1");
  });

  it("records the trigger source on the run", async () => {
    const p = project();
    store.addProject(p);
    await runProject(p, { store, logsRoot: join(work, "runs"), genId: () => "r2", triggeredBy: "alice" });
    expect((await store.getRun("r2"))?.triggeredBy).toBe("alice");
  });
});

describe("project API", () => {
  async function start(token?: string): Promise<string> {
    // workers: 1 so an enqueued project run actually executes (this suite awaits success).
    srv = await startTestServer({ store, logsRoot: join(work, "runs"), workers: 1, ...(token ? { token, authMode: "required" } : {}) });
    return srv.base;
  }

  it("creates, lists, and runs a project end to end", async () => {
    const base = await start();
    const created = (await (
      await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "app", repo, setup: project().setup }),
      })
    ).json()) as { id: string };
    expect(created.id).toMatch(/^proj-/);

    const list = (await (await fetch(`${base}/api/projects`)).json()) as Array<{ id: string }>;
    expect(list.map((p) => p.id)).toContain(created.id);

    // Project triggers enqueue (202 "queued") and complete asynchronously; wait
    // before asserting the enriched list/detail below.
    const run = (await (await fetch(`${base}/api/projects/${created.id}/run`, { method: "POST" })).json()) as { runId: string; status: string };
    expect(run.status).toBe("queued");
    await waitFor(async () => (await store.getRun(run.runId))?.status === "success");

    // the list endpoint now surfaces each project's most-recent run for the UI
    const enriched = (await (await fetch(`${base}/api/projects`)).json()) as Array<{ id: string; lastRun: { status: string } | null }>;
    const mine = enriched.find((p) => p.id === created.id);
    expect(mine?.lastRun?.status).toBe("success");

    // project detail returns the project + its runs
    const detail = (await (await fetch(`${base}/api/projects/${created.id}`)).json()) as { project: { id: string }; runs: Array<{ id: string }> };
    expect(detail.project.id).toBe(created.id);
    expect(detail.runs.length).toBe(1);
  });

  it("serves the multi-project SPA at /", async () => {
    const base = await start();
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain("FlowWright");
    expect(html).toContain("Projects");
    expect(html).toContain("/projects");
  });

  it("requires a token to create or run projects when configured", async () => {
    const base = await start("sekret");
    const noAuth = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x", repo }),
    });
    expect(noAuth.status).toBe(401);
  });

  it("edits, archives, and deletes a project", async () => {
    const base = await start();
    const id = ((await (await fetch(`${base}/api/projects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "a", repo }) })).json()) as { id: string }).id;

    const patched = await fetch(`${base}/api/projects/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "renamed", repo, branch: "main" }) });
    expect(patched.status).toBe(200);
    expect((await patched.json()) as unknown).toMatchObject({ name: "renamed", branch: "main", archived: false });

    const arch = await fetch(`${base}/api/projects/${id}/archive`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect((await arch.json()) as unknown).toMatchObject({ archived: true });
    const listed = (await (await fetch(`${base}/api/projects`)).json()) as Array<{ id: string; archived: boolean }>;
    expect(listed.find((p) => p.id === id)?.archived).toBe(true);

    const del = await fetch(`${base}/api/projects/${id}`, { method: "DELETE" });
    expect((await del.json()) as unknown).toMatchObject({ deleted: true });
    expect(((await (await fetch(`${base}/api/projects`)).json()) as Array<{ id: string }>).find((p) => p.id === id)).toBeUndefined();
  });

  it("admin-gates edit/delete and the audit log when a token is configured", async () => {
    const base = await start("sekret");
    store.addProject({ id: "p9", workspaceId: "ws-default", slug: "p9", name: "a", repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
    expect((await fetch(`${base}/api/projects/p9`, { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await fetch(`${base}/api/projects/p9`, { method: "DELETE" })).status).toBe(401);
    expect((await fetch(`${base}/api/audit`)).status).toBe(401);
  });

  it("audits mutations with the actor and target", async () => {
    const base = await start();
    const id = ((await (await fetch(`${base}/api/projects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "a", repo }) })).json()) as { id: string }).id;
    await fetch(`${base}/api/projects/${id}/archive`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

    const log = (await (await fetch(`${base}/api/audit`)).json()) as Array<{ action: string; actor: string; target: string }>;
    expect(log.map((a) => a.action)).toEqual(["project.archive", "project.create"]);
    expect(log.every((a) => a.actor === "anonymous" && a.target === id)).toBe(true);
  });
});
