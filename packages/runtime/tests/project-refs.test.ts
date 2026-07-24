/**
 * listProjectRefs groups a project's runs by ref (branch, or pr/N / mr/N for a PR) with the
 * latest run per ref; the changeNumber run filter narrows to a single PR. Backs the project
 * Branches overview + the branch/PR jump-to-runs UI (one-project-per-repo).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "../src/store.js";

let dir: string;
let store: RunStore;

const project = (id: string) => ({ id, workspaceId: "ws-default", slug: id, name: id, repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });

/** Enqueue a run tagged with a ref: a branch push, or a PR (changeNumber set). */
async function run(id: string, projectId: string, at: number, opts: { branch: string; provider?: string; changeNumber?: number }): Promise<void> {
  await store.enqueueRun({
    id, pipeline: "p", projectId, queuedAt: at, triggeredBy: "test",
    source: { provider: opts.provider ?? "github", repositoryId: "100", eventType: "push", ref: `refs/heads/${opts.branch}`, headRef: opts.branch, deliveryId: id, ...(opts.changeNumber !== undefined ? { changeNumber: opts.changeNumber } : {}) },
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-refs-"));
  store = await openRunStore(join(dir, "state.db"));
  await store.addProject(project("proj-a"));
  await store.addProject(project("proj-b"));
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("listProjectRefs", () => {
  it("groups by branch and PR, keeps the latest run per ref, newest activity first", async () => {
    await run("r1", "proj-a", 100, { branch: "main" });
    await run("r2", "proj-a", 300, { branch: "main" });        // newer run on main
    await run("r3", "proj-a", 200, { branch: "dev" });
    await run("r4", "proj-a", 400, { branch: "feature", changeNumber: 7 }); // PR
    await run("r5", "proj-a", 500, { branch: "feature", changeNumber: 7 }); // newer PR run
    await run("rx", "proj-b", 999, { branch: "main" });        // other project — excluded

    const refs = await store.listProjectRefs("proj-a");
    // Ordered by last activity desc: pr/7 (500), main (300), dev (200).
    expect(refs.map((r) => r.ref)).toEqual(["pr/7", "main", "dev"]);

    const pr = refs.find((r) => r.ref === "pr/7")!;
    expect(pr).toMatchObject({ kind: "pull_request", changeNumber: 7, branch: null, total: 2, lastRunId: "r5", lastStartedAt: 500 });

    const main = refs.find((r) => r.ref === "main")!;
    expect(main).toMatchObject({ kind: "branch", branch: "main", changeNumber: null, total: 2, lastRunId: "r2" });
  });

  it("labels GitLab merge requests mr/N", async () => {
    await run("g1", "proj-a", 100, { branch: "topic", provider: "gitlab", changeNumber: 42 });
    const refs = await store.listProjectRefs("proj-a");
    expect(refs.map((r) => r.ref)).toEqual(["mr/42"]);
    expect(refs[0]).toMatchObject({ kind: "pull_request", changeNumber: 42 });
  });

  it("filters runs by changeNumber (a single PR)", async () => {
    await run("r1", "proj-a", 100, { branch: "main" });
    await run("r2", "proj-a", 200, { branch: "feature", changeNumber: 7 });
    await run("r3", "proj-a", 300, { branch: "feature", changeNumber: 7 });
    const prRuns = await store.listRunsByWorkspace("ws-default", { changeNumber: 7 });
    expect(prRuns.map((r) => r.id).sort()).toEqual(["r2", "r3"]);
    const branchRuns = await store.listRunsByWorkspace("ws-default", { branch: "main" });
    expect(branchRuns.map((r) => r.id)).toEqual(["r1"]);
  });

  it("stamps git_branch from an explicit gitBranch (manual run against a branch)", async () => {
    // A manual run: no SCM source, an operator-chosen branch.
    await store.enqueueRun({ id: "m1", pipeline: "p", projectId: "proj-a", queuedAt: 1, gitBranch: "release/2.0" });
    expect((await store.getRun("m1"))?.gitBranch).toBe("release/2.0");
    // And it's findable via the branch filter + shows up as a project ref.
    expect((await store.listRunsByWorkspace("ws-default", { branch: "release/2.0" })).map((r) => r.id)).toEqual(["m1"]);
    expect((await store.listProjectRefs("proj-a")).map((r) => r.ref)).toContain("release/2.0");
  });
});
