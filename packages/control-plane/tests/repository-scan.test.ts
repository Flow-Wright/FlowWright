/**
 * auto-onboarding scan (org discovery): against the fake provider, scanning an
 * installation creates ONE managed project per repo whose pipeline file is present on any
 * branch (or open PR head), is idempotent, archives when the file is gone everywhere, and
 * never touches manual (unmanaged) links. Per-branch run gating is enforced at event time.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import * as svc from "../src/services/index.js";
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider, fakeRepository } from "../src/source-control/fake-provider.js";
import { scanInstallation } from "../src/source-control/repository-scan.js";
import { ensureWorkspaceForOrg, slugifyWorkspace } from "../src/workspaces.js";

let dir: string;
let store: RunStore;
let seq = 0;
let provider: FakeSourceControlProvider;

function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 1000, genId: () => `id${++seq}`, actor: "scm-onboard", providerRegistry: new SourceControlProviderRegistry([provider]), secretKey: Buffer.alloc(32, 7) };
}

const repo100 = fakeRepository({ providerRepositoryId: "100", owner: "acme", name: "api", defaultBranch: "main" });
const repo200 = fakeRepository({ providerRepositoryId: "200", owner: "acme", name: "web", defaultBranch: "main" });

/** (Re)seed the fake org and persist its repos to the store. */
function seedOrg(branches: Record<string, Array<{ name: string; commitSha: string }>>, files: Record<string, Record<string, string[]>>): void {
  provider.seed({ providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", repositories: [repo100, repo200], branches, files });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-scan-"));
  store = await openRunStore(join(dir, "state.db"));
  provider = new FakeSourceControlProvider();
  await store.createProviderInstallation({ id: "inst-1", workspaceId: "ws-default", provider: "fake", providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", accountType: "organization", state: "active", permissions: {}, repositorySelection: "all", createdAt: 0, autoScanEnabled: true, pipelinePath: "pipeline.ts" });
  await store.syncProviderRepositories("inst-1", [
    { id: "r1", providerRepositoryId: "100", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "https://fake.test/acme/api.git", webUrl: "w", defaultBranch: "main" },
    { id: "r2", providerRepositoryId: "200", owner: "acme", name: "web", fullName: "acme/web", cloneUrl: "https://fake.test/acme/web.git", webUrl: "w", defaultBranch: "main" },
  ], 0);
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("scanInstallation (repo project)", () => {
  it("creates one repo project when the pipeline file is present on any branch", async () => {
    // repo100: main has pipeline.ts, dev does not (present on main → project); repo200: none.
    seedOrg(
      { "100": [{ name: "main", commitSha: "s-100-main" }, { name: "dev", commitSha: "s-100-dev" }], "200": [{ name: "main", commitSha: "s-200-main" }] },
      { "100": { main: ["pipeline.ts"], dev: [] }, "200": { main: [] } },
    );
    const report = await scanInstallation(ctx(), "inst-1");
    expect(report).toMatchObject({ created: 1, archived: 0 });
    const links = await store.listLinksForInstallation("inst-1");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ providerRepositoryId: "100", branch: null, managed: true });
    expect(links[0]!.triggers).toEqual({ push: { branches: ["**"] }, pullRequest: { actions: ["opened", "synchronize", "reopened"] } });
    const project = await store.getProject(links[0]!.projectId);
    expect(project?.name).toBe("api");
    expect(project?.branch).toBeNull();
    expect(project?.archived).toBe(false);
  });

  it("is idempotent: a second scan makes no new project", async () => {
    seedOrg({ "100": [{ name: "main", commitSha: "s1" }] }, { "100": { main: ["pipeline.ts"] } });
    expect((await scanInstallation(ctx(), "inst-1")).created).toBe(1);
    const second = await scanInstallation(ctx(), "inst-1");
    expect(second).toMatchObject({ created: 0, archived: 0, skipped: 1 });
  });

  it("archives the repo project when the file is gone from all branches", async () => {
    seedOrg({ "100": [{ name: "main", commitSha: "s1" }] }, { "100": { main: ["pipeline.ts"] } });
    const first = await scanInstallation(ctx(), "inst-1");
    const projectId = (await store.listLinksForInstallation("inst-1"))[0]!.projectId;
    expect(first.created).toBe(1);
    // File removed on the only branch → a full (comprehensive) scan archives the project.
    seedOrg({ "100": [{ name: "main", commitSha: "s2" }] }, { "100": { main: [] } });
    const second = await scanInstallation(ctx(), "inst-1");
    expect(second.archived).toBe(1);
    expect((await store.getProject(projectId))?.archived).toBe(true);
  });

  it("a branch-scoped push scan never archives (it can't see the whole repo)", async () => {
    seedOrg({ "100": [{ name: "main", commitSha: "s1" }, { name: "dev", commitSha: "s2" }] }, { "100": { main: ["pipeline.ts"], dev: [] } });
    expect((await scanInstallation(ctx(), "inst-1")).created).toBe(1);
    const projectId = (await store.listLinksForInstallation("inst-1"))[0]!.projectId;
    // A push to `dev` (which lacks the file) must not archive the repo project — the pipeline
    // still lives on `main`, and a scoped scan only sees `dev`.
    const scoped = await scanInstallation(ctx(), "inst-1", { repositoryId: "100", branch: "dev" });
    expect(scoped.archived).toBe(0);
    expect((await store.getProject(projectId))?.archived).toBe(false);
  });

  it("syncs an unknown repo on-demand for a scoped push, then creates its project", async () => {
    // repo300 is known to the provider but not yet persisted — a brand-new repo under an
    // "all repositories" install whose push arrives before the reconciler synced it.
    const repo300 = fakeRepository({ providerRepositoryId: "300", owner: "acme", name: "new", defaultBranch: "main" });
    provider.seed({ providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", repositories: [repo100, repo200, repo300], branches: { "300": [{ name: "main", commitSha: "s-300" }] }, files: { "300": { main: ["pipeline.ts"] } } });
    expect(await store.getProviderRepository("inst-1", "300")).toBeNull();

    const report = await scanInstallation(ctx(), "inst-1", { repositoryId: "300", branch: "main" });
    expect(report.created).toBe(1);
    // The on-demand sync persisted it, and a managed repo project now exists.
    expect(await store.getProviderRepository("inst-1", "300")).not.toBeNull();
    const link = (await store.listLinksForInstallation("inst-1")).find((l) => l.providerRepositoryId === "300");
    expect(link).toMatchObject({ branch: null, managed: true });
    expect((await store.getProject(link!.projectId))?.name).toBe("new");
  });

  it("never prunes a manual (unmanaged) link", async () => {
    // A manual repo-level link for repo200 (branch null, managed false).
    await store.addProject({ id: "p-manual", workspaceId: "ws-default", slug: "p", name: "manual", repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
    await store.createProjectRepositoryLink({ projectId: "p-manual", workspaceId: "ws-default", installationId: "inst-1", providerRepositoryId: "200", pipelinePath: "pipeline.ts", createdAt: 0 });
    seedOrg({ "100": [{ name: "main", commitSha: "s1" }] }, { "100": { main: ["pipeline.ts"] } });
    await scanInstallation(ctx(), "inst-1");
    // The manual project is untouched by the scan's prune.
    expect((await store.getProject("p-manual"))?.archived).toBe(false);
  });
});

describe("scanInstallation (per-PR discovery)", () => {
  /** Enable PR discovery (and turn branch scanning off to isolate the PR pass). */
  async function enablePrOnly(): Promise<void> {
    await store.setProviderInstallationScan("inst-1", { autoScanEnabled: false, pipelinePath: "pipeline.ts", branchFilter: null, discoverPullRequests: true, updatedAt: 0 });
  }
  /** Seed the org with open PRs + files keyed by head SHA. */
  function seedPrs(pullRequests: Record<string, Array<{ number: number; headRef: string; baseRef: string; headSha: string; fork: boolean; author: { id: string; login: string } }>>, files: Record<string, Record<string, string[]>>): void {
    provider.seed({ providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", repositories: [repo100, repo200], pullRequests, files });
  }

  it("creates the repo project from an open PR whose head has the pipeline file", async () => {
    await enablePrOnly();
    seedPrs(
      { "100": [{ number: 7, headRef: "feature", baseRef: "main", headSha: "prsha7", fork: false, author: { id: "1", login: "dev" } }] },
      { "100": { prsha7: ["pipeline.ts"] } },
    );
    const report = await scanInstallation(ctx(), "inst-1");
    expect(report).toMatchObject({ created: 1, archived: 0 });
    const links = await store.listLinksForInstallation("inst-1");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ providerRepositoryId: "100", branch: null, managed: true });
    expect(links[0]!.triggers).toEqual({ push: { branches: ["**"] }, pullRequest: { actions: ["opened", "synchronize", "reopened"] } });
    const project = await store.getProject(links[0]!.projectId);
    expect(project?.name).toBe("api");
    expect(project?.branch).toBeNull();
  });

  it("creates no project for a fork PR alone", async () => {
    await enablePrOnly();
    seedPrs({ "100": [{ number: 9, headRef: "f", baseRef: "main", headSha: "h9", fork: true, author: { id: "1", login: "d" } }] }, { "100": { h9: ["pipeline.ts"] } });
    expect((await scanInstallation(ctx(), "inst-1")).created).toBe(0);
    expect(await store.listLinksForInstallation("inst-1")).toHaveLength(0);
  });

  it("archives the repo project when the last open PR closes (and no branch has the file)", async () => {
    await enablePrOnly();
    seedPrs({ "100": [{ number: 7, headRef: "f", baseRef: "main", headSha: "h1", fork: false, author: { id: "1", login: "d" } }] }, { "100": { h1: ["pipeline.ts"] } });
    const projectId = (await scanInstallation(ctx(), "inst-1"), (await store.listLinksForInstallation("inst-1"))[0]!.projectId);
    // PR merged/closed → no open PR head has the file → a full scan archives the repo project.
    seedPrs({ "100": [] }, { "100": {} });
    expect((await scanInstallation(ctx(), "inst-1")).archived).toBe(1);
    expect((await store.getProject(projectId))?.archived).toBe(true);
  });
});

describe("ensureWorkspaceForOrg", () => {
  it("slugifies an org login into a valid workspace slug", () => {
    expect(slugifyWorkspace("Acme-Co")).toBe("acme-co");
    expect(slugifyWorkspace("My Org!!")).toBe("my-org");
    expect(slugifyWorkspace("__weird__")).toBe("weird");
    expect(slugifyWorkspace("!!!")).toBe("org");
  });

  it("creates a workspace for an org, grants the admin, and is idempotent", async () => {
    const c = ctx();
    const ws = await ensureWorkspaceForOrg(c, { orgLogin: "Acme-Co", grantUserId: "u-1" });
    expect(ws).toMatchObject({ slug: "acme-co", name: "Acme-Co" });
    expect((await store.getWorkspaceMember(ws.id, "u-1"))?.role).toBe("workspace_admin");
    // Second call reuses the same workspace (stable mapping by slug).
    const again = await ensureWorkspaceForOrg(c, { orgLogin: "Acme-Co", grantUserId: "u-1" });
    expect(again.id).toBe(ws.id);
    expect((await store.listWorkspaces()).filter((w) => w.slug === "acme-co")).toHaveLength(1);
  });
});
