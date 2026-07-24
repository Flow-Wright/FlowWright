/**
 * Commit-history backfill: against the fake provider, a tick pulls the tracked branch's
 * commit history for a linked repo, and separately backfills commit metadata for a run's
 * `git_sha` that has no `commits` row yet — with a tombstone row for a SHA the provider
 * can't find, so it isn't refetched every tick.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import * as svc from "../src/services/index.js";
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider, fakeRepository } from "../src/source-control/fake-provider.js";
import { createCommitBackfillReconciler } from "../src/source-control/commit-backfill-reconciler.js";

let dir: string;
let store: RunStore;
let provider: FakeSourceControlProvider;

function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 5000, genId: () => "id", actor: "commit-backfill", providerRegistry: new SourceControlProviderRegistry([provider]), secretKey: Buffer.alloc(32, 7) };
}

const repo100 = fakeRepository({ providerRepositoryId: "100", owner: "acme", name: "api", defaultBranch: "main" });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-commits-"));
  store = await openRunStore(join(dir, "state.db"));
  provider = new FakeSourceControlProvider();
  provider.seed({
    providerInstallationId: "gh-a",
    accountId: "7",
    accountLogin: "acme",
    repositories: [repo100],
    commits: { "100": { main: [{ sha: "sha-1", message: "first", authorName: "Ann", authorEmail: "ann@acme.test", authoredAt: 1000 }] } },
  });
  await store.createProviderInstallation({ id: "inst-1", workspaceId: "ws-default", provider: "fake", configId: "fake", providerInstallationId: "gh-a", accountId: "7", accountLogin: "acme", accountType: "organization", state: "active", permissions: {}, repositorySelection: "all", createdAt: 0 });
  await store.syncProviderRepositories("inst-1", [
    { id: "r1", providerRepositoryId: "100", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "https://fake.test/acme/api.git", webUrl: "w", defaultBranch: "main" },
  ], 0);
  await store.addProject({ id: "p1", workspaceId: "ws-default", slug: "api", name: "api", repo: ".", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: 0, preferredLabels: [] });
  await store.createProjectRepositoryLink({ projectId: "p1", workspaceId: "ws-default", installationId: "inst-1", providerRepositoryId: "100", pipelinePath: "pipeline.ts", branch: "main", createdAt: 0 });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("CommitBackfillReconciler", () => {
  it("pulls the tracked branch's commit history into the commits table", async () => {
    const reconciler = createCommitBackfillReconciler({ ctx: ctx() });
    await reconciler.tick(5000);
    await store.startRun({ id: "run-1", pipeline: "pipeline.ts", startedAt: 0, gitSha: "sha-1", projectId: "p1" });
    const commit = await store.getCommitForRun("run-1");
    expect(commit).toMatchObject({ sha: "sha-1", message: "first", authorName: "Ann" });
  });

  it("backfills a run's missing commit, and tombstones a SHA the provider can't find", async () => {
    await store.startRun({ id: "run-1", pipeline: "pipeline.ts", startedAt: 0, gitSha: "sha-1", projectId: "p1" });
    await store.startRun({ id: "run-2", pipeline: "pipeline.ts", startedAt: 0, gitSha: "sha-unknown", projectId: "p1" });
    expect(await store.getCommitForRun("run-1")).toBeNull();

    const reconciler = createCommitBackfillReconciler({ ctx: ctx() });
    await reconciler.tick(5000);

    const known = await store.getCommitForRun("run-1");
    expect(known).toMatchObject({ sha: "sha-1", message: "first" });
    const tombstoned = await store.getCommitForRun("run-2");
    expect(tombstoned).toMatchObject({ sha: "sha-unknown", message: "" });
    expect(await store.listRunShasMissingCommit(10)).toHaveLength(0);
  });
});
