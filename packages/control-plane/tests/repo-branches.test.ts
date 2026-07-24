/**
 * listWorkspaceProjectRepoBranches: the run-against-branch picker's data. Returns the repo's
 * real branches (via the SCM adapter) with the default first; empty for a non-SCM project or a
 * provider that throws (fail-soft).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import type { Principal } from "../src/auth.js";
import * as svc from "../src/services/index.js";
import { userActor } from "../src/workspace-access.js";
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider } from "../src/source-control/fake-provider.js";
import { listWorkspaceProjectRepoBranches } from "../src/workspace-projects.js";

let dir: string;
let store: RunStore;
let seq = 0;
let provider: FakeSourceControlProvider;
const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };

function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 1000, genId: () => `id${++seq}`, actor: "test", providerRegistry: new SourceControlProviderRegistry([provider]), secretKey: Buffer.alloc(32, 7) };
}

async function project(id: string): Promise<void> {
  await store.addProject({ id, workspaceId: "ws-default", slug: "p", name: id, repo: "https://fake.test/acme/api.git", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-repobr-"));
  store = await openRunStore(join(dir, "state.db"));
  provider = new FakeSourceControlProvider();
  provider.seed({ providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", repositories: [], branches: { "100": [{ name: "dev", commitSha: "d" }, { name: "main", commitSha: "m" }, { name: "feature", commitSha: "f" }] } });
  await store.addUser({ id: admin.id, name: admin.name, tokenHash: "th", role: admin.role, createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
  await store.createProviderInstallation({ id: "inst-1", workspaceId: "ws-default", provider: "fake", providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", accountType: "organization", state: "active", permissions: {}, repositorySelection: "all", createdAt: 0 });
  await store.syncProviderRepositories("inst-1", [{ id: "r1", providerRepositoryId: "100", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "https://fake.test/acme/api.git", webUrl: "w", defaultBranch: "main" }], 0);
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("listWorkspaceProjectRepoBranches", () => {
  it("lists the repo's branches with the default first", async () => {
    await project("proj-a");
    await store.createProjectRepositoryLink({ projectId: "proj-a", workspaceId: "ws-default", installationId: "inst-1", providerRepositoryId: "100", pipelinePath: "pipeline.ts", branch: null, managed: true, createdAt: 0 });
    const r = await listWorkspaceProjectRepoBranches(ctx(), userActor(admin), "ws-default", "proj-a");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.defaultBranch).toBe("main");
      expect(r.value.branches).toEqual(["main", "dev", "feature"]);
    }
  });

  it("returns an empty branch list for a project with no repository link", async () => {
    await project("proj-manual");
    const r = await listWorkspaceProjectRepoBranches(ctx(), userActor(admin), "ws-default", "proj-manual");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.branches).toEqual([]);
  });

  it("fails soft (empty) when the provider throws", async () => {
    await project("proj-b");
    await store.createProjectRepositoryLink({ projectId: "proj-b", workspaceId: "ws-default", installationId: "inst-1", providerRepositoryId: "100", pipelinePath: "pipeline.ts", branch: null, managed: true, createdAt: 0 });
    provider.listBranchesBehavior = () => { throw new Error("provider down"); };
    const r = await listWorkspaceProjectRepoBranches(ctx(), userActor(admin), "ws-default", "proj-b");
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.value.branches).toEqual([]); expect(r.value.defaultBranch).toBe("main"); }
  });
});
