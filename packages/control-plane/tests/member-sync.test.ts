/**
 * org-member→workspace-member mapping: against the fake provider, syncing an
 * installation maps members matched by a proven external identity into managed workspace
 * memberships, skips unmatched members (never creating users), removes managed grants when
 * a member leaves the org, and never touches a manual grant.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import * as svc from "../src/services/index.js";
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider } from "../src/source-control/fake-provider.js";
import { syncInstallationMembers } from "../src/source-control/member-sync-reconciler.js";
import type { NormalizedOrgMember } from "../src/source-control/provider-adapter.js";

let dir: string;
let store: RunStore;
let provider: FakeSourceControlProvider;

function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 1000, genId: () => "id", actor: "member-sync", providerRegistry: new SourceControlProviderRegistry([provider]), secretKey: Buffer.alloc(32, 7) };
}

function seedMembers(members: NormalizedOrgMember[]): void {
  provider.seed({ providerInstallationId: "gh-a", accountId: "7", accountLogin: "acme", repositories: [], members });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-members-"));
  store = await openRunStore(join(dir, "state.db"));
  provider = new FakeSourceControlProvider();
  await store.createProviderInstallation({ id: "inst-1", workspaceId: "ws-default", provider: "fake", configId: "fake", providerInstallationId: "gh-a", accountId: "7", accountLogin: "acme", accountType: "organization", state: "active", permissions: {}, repositorySelection: "all", createdAt: 0, syncMembers: true });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("syncInstallationMembers", () => {
  it("maps a member matched by proven identity, by role; skips the unmatched", async () => {
    await store.addUser({ id: "u-admin", name: "adminuser", tokenHash: "t-admin", kind: "human", role: "member", createdAt: 0 });
    await store.upsertExternalIdentity({ configId: "fake", provider: "fake", providerUserId: "p-admin", userId: "u-admin", login: "admin", verifiedAt: 0 });
    seedMembers([
      { providerUserId: "p-admin", login: "admin", role: "admin" },
      { providerUserId: "p-nolink", login: "ghost", role: "member" },
    ]);
    const report = await syncInstallationMembers(ctx(), "inst-1");
    expect(report).toMatchObject({ mapped: 1, unmatched: 1, removed: 0 });
    const member = await store.getWorkspaceMember("ws-default", "u-admin");
    expect(member).toMatchObject({ role: "workspace_admin", managed: true });
    // No user was created for the unmatched member.
    expect(await store.listWorkspaceMembers("ws-default")).toHaveLength(1);
  });

  it("removes a managed membership when the member leaves the org", async () => {
    await store.addUser({ id: "u-1", name: "user1", tokenHash: "t-1", kind: "human", role: "member", createdAt: 0 });
    await store.upsertExternalIdentity({ configId: "fake", provider: "fake", providerUserId: "p-1", userId: "u-1", login: "u1", verifiedAt: 0 });
    seedMembers([{ providerUserId: "p-1", login: "u1", role: "member" }]);
    expect((await syncInstallationMembers(ctx(), "inst-1")).mapped).toBe(1);
    // Member leaves the org → managed grant removed.
    seedMembers([]);
    expect((await syncInstallationMembers(ctx(), "inst-1")).removed).toBe(1);
    expect(await store.getWorkspaceMember("ws-default", "u-1")).toBeNull();
  });

  it("never removes or downgrades a manual (unmanaged) membership", async () => {
    await store.addUser({ id: "u-manual", name: "manualuser", tokenHash: "t-manual", kind: "human", role: "member", createdAt: 0 });
    await store.setWorkspaceMember({ workspaceId: "ws-default", userId: "u-manual", role: "workspace_admin", createdAt: 0 });
    await store.upsertExternalIdentity({ configId: "fake", provider: "fake", providerUserId: "p-manual", userId: "u-manual", login: "m", verifiedAt: 0 });
    // The member is in the org (role member) but has a manual admin grant.
    seedMembers([{ providerUserId: "p-manual", login: "m", role: "member" }]);
    await syncInstallationMembers(ctx(), "inst-1");
    const member = await store.getWorkspaceMember("ws-default", "u-manual");
    // Manual grant preserved: still admin, still unmanaged.
    expect(member).toMatchObject({ role: "workspace_admin", managed: false });
    // And a later org-leave must not remove it.
    seedMembers([]);
    expect((await syncInstallationMembers(ctx(), "inst-1")).removed).toBe(0);
    expect(await store.getWorkspaceMember("ws-default", "u-manual")).not.toBeNull();
  });

  it("is a no-op when the toggle is off", async () => {
    await store.setProviderInstallationScan("inst-1", { autoScanEnabled: false, pipelinePath: null, branchFilter: null, syncMembers: false, updatedAt: 0 });
    seedMembers([{ providerUserId: "p-1", login: "u1", role: "member" }]);
    expect(await syncInstallationMembers(ctx(), "inst-1")).toMatchObject({ mapped: 0, unmatched: 0, removed: 0 });
  });
});
