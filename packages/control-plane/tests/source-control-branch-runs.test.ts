/**
 * One project per repo: every branch and PR triggers runs on the SINGLE repo project,
 * each run tagged with its own ref; the consume-time pipeline-presence gate skips a push
 * whose ref lacks the pipeline file (no noisy failed run).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import * as svc from "../src/services/index.js";
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider, fakeRepository } from "../src/source-control/fake-provider.js";
import { consumeSourceControlEvent } from "../src/provider-events.js";
import type { SourceControlEvent } from "../src/source-control/provider-adapter.js";

let dir: string;
let store: RunStore;
let seq = 0;
let provider: FakeSourceControlProvider;
const PROJECT_ID = "proj-repo";
const REPO_WIDE = { push: { branches: ["**"] }, pullRequest: { actions: ["opened", "synchronize", "reopened"] } };

function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 1000, genId: () => `id${++seq}`, actor: "test", providerRegistry: new SourceControlProviderRegistry([provider]), secretKey: Buffer.alloc(32, 7) };
}

function push(deliveryId: string, branch: string, sha: string): SourceControlEvent {
  return { provider: "fake", installationId: "inst-1", repositoryId: "100", deliveryId, type: "push", ref: `refs/heads/${branch}`, branch, sha, sender: { id: "1", login: "dev" }, fork: false, receivedAt: "t" };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-branchruns-"));
  store = await openRunStore(join(dir, "state.db"));
  seq = 0;
  provider = new FakeSourceControlProvider();
  // pipeline.ts present at "has"/"has2", absent at "nofile" (files map is authoritative).
  provider.seed({ providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", repositories: [fakeRepository({ providerRepositoryId: "100", owner: "acme", name: "api", defaultBranch: "main" })], files: { "100": { has: ["pipeline.ts"], has2: ["pipeline.ts"] } } });
  await store.createProviderInstallation({ id: "inst-1", workspaceId: "ws-default", provider: "fake", providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", accountType: "organization", state: "active", permissions: {}, repositorySelection: "all", createdAt: 0, autoScanEnabled: true, pipelinePath: "pipeline.ts" });
  await store.addProject({ id: PROJECT_ID, workspaceId: "ws-default", slug: "p", name: "acme/api", repo: "https://fake.test/acme/api.git", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
  await store.createProjectRepositoryLink({ projectId: PROJECT_ID, workspaceId: "ws-default", installationId: "inst-1", providerRepositoryId: "100", pipelinePath: "pipeline.ts", branch: null, managed: true, triggers: REPO_WIDE, createdAt: 0 });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("one project per repo — per-branch runs", () => {
  it("pushes to two branches produce two runs on the same project", async () => {
    const a = await consumeSourceControlEvent(ctx(), push("d1", "main", "has"));
    const b = await consumeSourceControlEvent(ctx(), push("d2", "feature", "has2"));
    expect(a.triggered && b.triggered).toBe(true);
    if (a.triggered && b.triggered) expect(a.projectId).toBe(b.projectId);
    expect(await store.listProjectRuns(PROJECT_ID, 10)).toHaveLength(2);
  });

  it("skips a push whose ref lacks the pipeline file (consume-time gate)", async () => {
    const res = await consumeSourceControlEvent(ctx(), push("d3", "docs", "nofile"));
    expect(res.triggered).toBe(false);
    expect(await store.getRunByDeliveryId("d3")).toBeNull();
    expect(await store.listProjectRuns(PROJECT_ID, 10)).toHaveLength(0);
  });

  it("folds a pull_request onto the same repo project", async () => {
    const res = await consumeSourceControlEvent(ctx(), { ...push("d4", "feature", "has"), type: "pull_request", action: "opened", changeNumber: 7, ref: "refs/pull/7/head", headRef: "feature" });
    expect(res.triggered).toBe(true);
    if (res.triggered) expect(res.projectId).toBe(PROJECT_ID);
  });
});
