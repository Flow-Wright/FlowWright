/**
 * auto-onboarding via webhook: a push to a branch that contains the pipeline
 * file first onboards the repo project (scoped scan), then that same push triggers its
 * first run. A push whose branch lacks the file onboards nothing and triggers nothing
 * (the consume-time pipeline-presence gate skips it).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import * as svc from "../src/services/index.js";
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider, fakeRepository } from "../src/source-control/fake-provider.js";
import { processDelivery } from "../src/source-control/webhook-ingest.js";

let dir: string;
let store: RunStore;
let seq = 0;
let provider: FakeSourceControlProvider;

function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 1000, genId: () => `id${++seq}`, actor: "test", providerRegistry: new SourceControlProviderRegistry([provider]), secretKey: Buffer.alloc(32, 7) };
}

const repo100 = fakeRepository({ providerRepositoryId: "100", owner: "acme", name: "api", defaultBranch: "main" });

async function pushDelivery(id: string, branch: string): Promise<void> {
  await store.insertProviderDelivery({
    id,
    installationId: "inst-1",
    provider: "fake",
    providerDeliveryId: id,
    eventType: "push",
    signatureValid: true,
    status: "received",
    event: { provider: "fake", installationId: "inst-1", repositoryId: "100", deliveryId: id, type: "push", ref: `refs/heads/${branch}`, sha: `sha-${branch}`, sender: { id: "1", login: "dev" }, fork: false, receivedAt: "t" },
    receivedAt: 10,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-autoscan-wh-"));
  store = await openRunStore(join(dir, "state.db"));
  seq = 0;
  provider = new FakeSourceControlProvider();
  // File present both under the branch name (scan discovery) and the event SHA (consume gate).
  provider.seed({ providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", repositories: [repo100], branches: { "100": [{ name: "main", commitSha: "sha-main" }] }, files: { "100": { main: ["pipeline.ts"], "sha-main": ["pipeline.ts"] } } });
  await store.createProviderInstallation({ id: "inst-1", workspaceId: "ws-default", provider: "fake", providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", accountType: "organization", state: "active", permissions: {}, repositorySelection: "all", createdAt: 0, autoScanEnabled: true, pipelinePath: "pipeline.ts" });
  await store.syncProviderRepositories("inst-1", [{ id: "r1", providerRepositoryId: "100", owner: "acme", name: "api", fullName: "acme/api", cloneUrl: "https://fake.test/acme/api.git", webUrl: "w", defaultBranch: "main" }], 0);
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("auto-onboarding via webhook", () => {
  it("onboards the pushed branch and triggers its first run", async () => {
    await pushDelivery("d1", "main");
    await processDelivery(ctx(), "d1");
    // The repo project now exists (one link, branch NULL)...
    const links = await store.listLinksForInstallation("inst-1");
    expect(links.map((l) => l.branch)).toEqual([null]);
    const project = await store.getProject(links[0]!.projectId);
    expect(project?.name).toBe("api");
    //...and this push triggered its first run.
    const run = await store.getRunByDeliveryId("d1");
    expect(run?.projectId).toBe(links[0]!.projectId);
    expect((await store.getProviderDelivery("d1"))?.status).toBe("processed");
  });

  it("does not onboard or trigger for a branch without the pipeline file", async () => {
    provider.seed({ providerInstallationId: "gh-a", accountId: "7", accountLogin: "Acme-Co", repositories: [repo100], branches: { "100": [{ name: "feature", commitSha: "sha-feature" }] }, files: { "100": { feature: [] } } });
    await pushDelivery("d2", "feature");
    await processDelivery(ctx(), "d2");
    expect(await store.listLinksForInstallation("inst-1")).toHaveLength(0);
    expect(await store.getRunByDeliveryId("d2")).toBeNull();
    expect((await store.getProviderDelivery("d2"))?.status).toBe("skipped");
  });
});
