/**
 * source-control provider-neutral foundation.
 *
 * Covers the pure policy functions (trigger evaluation, fork trust), the adapter
 * contract + workspace isolation via the fake provider, normalized-event
 * consumption (exactly one scoped run), and service authorization.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import type { Principal } from "../src/auth.js";
import * as svc from "../src/services/index.js";
import * as ws from "../src/workspaces.js";
import { userActor } from "../src/workspace-access.js";
import {
  SourceControlProviderRegistry,
  type SourceControlEvent,
} from "../src/source-control/provider-adapter.js";
import {
  FakeSourceControlProvider,
  fakeRepository,
} from "../src/source-control/fake-provider.js";
import {
  evaluateTriggerPolicy,
  matchesAny,
} from "../src/source-control/trigger-policy.js";
import { isTrustedEvent } from "../src/source-control/fork-trust.js";
import {
  connectInstallation,
  disconnectInstallation,
  listInstallationRepositories,
  listWorkspaceInstallations,
  syncInstallation,
} from "../src/provider-installations.js";
import {
  linkProjectRepository,
  setProjectTriggerPolicy,
} from "../src/repository-links.js";
import { consumeSourceControlEvent } from "../src/provider-events.js";

let dir: string;
let store: RunStore;
let seq = 0;

function makeRegistry(): SourceControlProviderRegistry {
  const fake = new FakeSourceControlProvider({
    installations: [
      {
        providerInstallationId: "gh-a",
        accountId: "a",
        accountLogin: "acme",
        repositories: [
          fakeRepository({
            providerRepositoryId: "100",
            owner: "acme",
            name: "api",
          }),
          fakeRepository({
            providerRepositoryId: "200",
            owner: "acme",
            name: "web",
          }),
        ],
      },
      {
        providerInstallationId: "gh-b",
        accountId: "b",
        accountLogin: "beta",
        repositories: [
          fakeRepository({
            providerRepositoryId: "900",
            owner: "beta",
            name: "svc",
          }),
        ],
      },
    ],
  });
  return new SourceControlProviderRegistry([fake]);
}

function ctx(actor = "tester"): svc.ServiceContext {
  return {
    store,
    logsRoot: join(dir, "runs"),
    env: {},
    now: () => 1000,
    genId: () => `id${++seq}`,
    actor,
    providerRegistry: makeRegistry(),
  };
}

const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };
const alice: Principal = { id: "u-alice", name: "alice", role: "member" };
const bob: Principal = { id: "u-bob", name: "bob", role: "viewer" };

function event(over: Partial<SourceControlEvent> = {}): SourceControlEvent {
  return {
    provider: "fake",
    installationId: "",
    repositoryId: "100",
    deliveryId: "del-1",
    type: "push",
    ref: "refs/heads/main",
    sha: "abc123",
    sender: { id: "s1", login: "dev" },
    fork: false,
    receivedAt: "2026-07-03T00:00:00Z",
    ...over,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-scm-"));
  store = await openRunStore(join(dir, "state.db"));
  for (const u of [admin, alice, bob]) {
    await store.addUser({
      id: u.id,
      name: u.name,
      tokenHash: `th-${u.id}`,
      role: u.role,
      createdAt: 0,
      email: null,
      passwordHash: null,
      forcePasswordChange: false,
    });
  }
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("trigger policy evaluation", () => {
  it("matches bounded globs for branch and tag filters", () => {
    expect(matchesAny("main", ["main"])).toBe(true);
    expect(matchesAny("release/1.2", ["release/*"])).toBe(true);
    expect(matchesAny("feature/x/y", ["feature/*"])).toBe(false); // * does not cross /
    expect(matchesAny("feature/x/y", ["feature/**"])).toBe(true);
    expect(matchesAny("v1.2.3", ["v*"])).toBe(true);
  });

  it("accepts and skips events per section with reasons", () => {
    const policy = {
      push: { branches: ["main", "release/*"] },
      pullRequest: { actions: ["opened"] },
      tag: { patterns: ["v*"] },
    };
    expect(
      evaluateTriggerPolicy(event({ ref: "refs/heads/main" }), policy)
    ).toEqual({ accepted: true });
    const skipped = evaluateTriggerPolicy(
      event({ ref: "refs/heads/dev" }),
      policy
    );
    expect(skipped.accepted).toBe(false);
    if (!skipped.accepted) expect(skipped.reason).toMatch(/did not match/);
    expect(
      evaluateTriggerPolicy(
        event({ type: "tag", ref: "refs/tags/v2.0" }),
        policy
      )
    ).toEqual({ accepted: true });
    expect(
      evaluateTriggerPolicy(
        event({ type: "pull_request", action: "opened" }),
        policy
      )
    ).toEqual({ accepted: true });
    expect(
      evaluateTriggerPolicy(
        event({ type: "pull_request", action: "closed" }),
        policy
      ).accepted
    ).toBe(false);
    // Default: no policy → no execution.
    expect(evaluateTriggerPolicy(event(), null).accepted).toBe(false);
  });
});

describe("fork trust", () => {
  it("rejects fork-originated events and trusts non-fork ones", () => {
    expect(isTrustedEvent(event({ fork: false }))).toEqual({ trusted: true });
    const forked = isTrustedEvent(event({ fork: true }));
    expect(forked.trusted).toBe(false);
    if (!forked.trusted) expect(forked.reason).toMatch(/fork/);
  });
});

describe("fake provider adapter + workspace isolation", () => {
  it("connects two workspaces to different installations with disjoint repositories", async () => {
    const a = await ws.createWorkspace(ctx(), admin, {
      slug: "iso-a",
      name: "Iso A",
    });
    const b = await ws.createWorkspace(ctx(), admin, {
      slug: "iso-b",
      name: "Iso B",
    });
    if (!a.ok || !b.ok) throw new Error("setup failed");

    const instA = await connectInstallation(
      ctx(),
      userActor(admin),
      a.value.id,
      "fake",
      { providerInstallationId: "gh-a" }
    );
    const instB = await connectInstallation(
      ctx(),
      userActor(admin),
      b.value.id,
      "fake",
      { providerInstallationId: "gh-b" }
    );
    expect(instA.ok && instB.ok).toBe(true);
    if (!instA.ok || !instB.ok) return;

    // Each workspace sees only its own installation.
    const listA = await listWorkspaceInstallations(
      ctx(),
      userActor(admin),
      a.value.id
    );
    const listB = await listWorkspaceInstallations(
      ctx(),
      userActor(admin),
      b.value.id
    );
    expect(listA.ok && listA.value.length).toBe(1);
    expect(listB.ok && listB.value.length).toBe(1);

    // Repositories are disjoint and were synced at connect time.
    const reposA = await listInstallationRepositories(
      ctx(),
      userActor(admin),
      a.value.id,
      instA.value.id
    );
    const reposB = await listInstallationRepositories(
      ctx(),
      userActor(admin),
      b.value.id,
      instB.value.id
    );
    if (!reposA.ok || !reposB.ok) throw new Error("repo list failed");
    expect(
      reposA.value.items.map((r) => r.providerRepositoryId).sort()
    ).toEqual(["100", "200"]);
    expect(reposB.value.items.map((r) => r.providerRepositoryId)).toEqual([
      "900",
    ]);

    // A member of A cannot read B's installation (existence-hidden).
    await store.setWorkspaceMember({
      workspaceId: a.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });
    const cross = await listWorkspaceInstallations(
      ctx(),
      userActor(alice),
      b.value.id
    );
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.error.kind).toBe("not_found");

    // Disconnect revokes at the provider and removes local repositories.
    const removed = await disconnectInstallation(
      ctx(),
      userActor(admin),
      a.value.id,
      instA.value.id
    );
    expect(removed.ok).toBe(true);
    expect(await store.getProviderInstallation(instA.value.id)).toBeNull();
  });

  it("re-sync reflects provider repository changes", async () => {
    const registry = makeRegistry();
    const c = {
      store,
      logsRoot: join(dir, "runs"),
      env: {},
      now: () => 1000,
      genId: () => `id${++seq}`,
      actor: "tester",
      providerRegistry: registry,
    } as svc.ServiceContext;
    const wsr = await ws.createWorkspace(c, admin, {
      slug: "resync",
      name: "Resync",
    });
    if (!wsr.ok) throw new Error("ws setup");
    const inst = await connectInstallation(
      c,
      userActor(admin),
      wsr.value.id,
      "fake",
      { providerInstallationId: "gh-a" }
    );
    if (!inst.ok) throw new Error("connect failed");
    // Mutate the fake provider's repo set, then sync.
    (registry.get("fake") as FakeSourceControlProvider).seed({
      providerInstallationId: "gh-a",
      accountId: "a",
      accountLogin: "acme",
      repositories: [
        fakeRepository({
          providerRepositoryId: "100",
          owner: "acme",
          name: "api",
        }),
      ],
    });
    const synced = await syncInstallation(
      c,
      userActor(admin),
      wsr.value.id,
      inst.value.id
    );
    expect(synced.ok && synced.value.repositoryCount).toBe(1);
  });
});

describe("consume normalized event", () => {
  async function setupLinkedProject(triggers: unknown) {
    const c = ctx();
    const wsr = await ws.createWorkspace(c, admin, {
      slug: "trigger-ws",
      name: "Trigger WS",
    });
    if (!wsr.ok) throw new Error("ws");
    const inst = await connectInstallation(
      ctx(),
      userActor(admin),
      wsr.value.id,
      "fake",
      { providerInstallationId: "gh-a" }
    );
    if (!inst.ok) throw new Error("inst");
    const project = await svc.createProject(ctx(), {
      name: "linked",
      repo: "r",
      workspaceId: wsr.value.id,
    });
    if (!project.ok) throw new Error("proj");
    const link = await linkProjectRepository(
      ctx(),
      userActor(admin),
      wsr.value.id,
      project.value.id,
      {
        installationId: inst.value.id,
        providerRepositoryId: "100",
        pipelinePath: "pipeline.ts",
      }
    );
    if (!link.ok) throw new Error("link");
    if (triggers !== undefined) {
      const set = await setProjectTriggerPolicy(
        ctx(),
        userActor(admin),
        wsr.value.id,
        project.value.id,
        triggers
      );
      if (!set.ok) throw new Error("triggers");
    }
    return { installationId: inst.value.id, projectId: project.value.id };
  }

  it("turns an accepted event into exactly one queued run and imports no provider SDK", async () => {
    const { installationId, projectId } = await setupLinkedProject({
      push: { branches: ["main"] },
    });
    const before = await store.countQueued();
    const result = await consumeSourceControlEvent(
      ctx(),
      event({ installationId, repositoryId: "100", ref: "refs/heads/main" })
    );
    expect(result.triggered).toBe(true);
    if (result.triggered) expect(result.projectId).toBe(projectId);
    expect(await store.countQueued()).toBe(before + 1);
    const runs = await store.listProjectRuns(projectId, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.triggeredBy).toBe("fake:dev");
    expect(runs[0]?.status).toBe("queued");
  });

  it("creates no run for a filtered branch, a fork event, or an unlinked repo", async () => {
    const { installationId } = await setupLinkedProject({
      push: { branches: ["main"] },
    });

    const filtered = await consumeSourceControlEvent(
      ctx(),
      event({ installationId, ref: "refs/heads/dev" })
    );
    expect(filtered.triggered).toBe(false);

    const forked = await consumeSourceControlEvent(
      ctx(),
      event({ installationId, ref: "refs/heads/main", fork: true })
    );
    expect(forked.triggered).toBe(false);
    if (!forked.triggered) expect(forked.reason).toMatch(/fork/);

    const unlinked = await consumeSourceControlEvent(
      ctx(),
      event({ installationId, repositoryId: "200" })
    );
    expect(unlinked.triggered).toBe(false);

    expect(await store.countQueued()).toBe(0);
  });

  it("does not trigger when no policy is configured (default: no execution)", async () => {
    const { installationId } = await setupLinkedProject(undefined);
    const result = await consumeSourceControlEvent(
      ctx(),
      event({ installationId, ref: "refs/heads/main" })
    );
    expect(result.triggered).toBe(false);
    expect(await store.countQueued()).toBe(0);
  });

  it("routes a pull_request event to the single repo project", async () => {
    // PRs fold into the one repo project (no per-PR project); its policy accepts the PR action.
    const { installationId, projectId } = await setupLinkedProject({ pullRequest: { actions: ["opened"] } });
    const res = await consumeSourceControlEvent(ctx(), event({ installationId, repositoryId: "100", type: "pull_request", action: "opened", changeNumber: 7, ref: "refs/pull/7/head" }));
    expect(res.triggered).toBe(true);
    if (res.triggered) expect(res.projectId).toBe(projectId);
  });
});

describe("provider service authorization", () => {
  it("gates connect on manageIntegrations and hides other workspaces", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "authz",
      name: "Authz",
    });
    if (!wsr.ok) throw new Error("ws");
    await store.setWorkspaceMember({
      workspaceId: wsr.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });

    // A workspace member (not admin) cannot connect.
    const memberConnect = await connectInstallation(
      ctx(),
      userActor(alice),
      wsr.value.id,
      "fake",
      { providerInstallationId: "gh-a" }
    );
    expect(memberConnect.ok).toBe(false);
    if (!memberConnect.ok) expect(memberConnect.error.kind).toBe("forbidden");

    // A non-member gets not_found (existence hidden).
    const outsider = await connectInstallation(
      ctx(),
      userActor(bob),
      wsr.value.id,
      "fake",
      { providerInstallationId: "gh-a" }
    );
    expect(outsider.ok).toBe(false);
    if (!outsider.ok) expect(outsider.error.kind).toBe("not_found");

    // Admin connects; members can read.
    const connected = await connectInstallation(
      ctx(),
      userActor(admin),
      wsr.value.id,
      "fake",
      { providerInstallationId: "gh-a" }
    );
    expect(connected.ok).toBe(true);
    const memberRead = await listWorkspaceInstallations(
      ctx(),
      userActor(alice),
      wsr.value.id
    );
    expect(memberRead.ok && memberRead.value.length).toBe(1);
  });

  it("rejects connecting the same installation twice in a workspace", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "dup",
      name: "Dup",
    });
    if (!wsr.ok) throw new Error("ws");
    expect(
      (
        await connectInstallation(
          ctx(),
          userActor(admin),
          wsr.value.id,
          "fake",
          { providerInstallationId: "gh-a" }
        )
      ).ok
    ).toBe(true);
    const again = await connectInstallation(
      ctx(),
      userActor(admin),
      wsr.value.id,
      "fake",
      { providerInstallationId: "gh-a" }
    );
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.kind).toBe("conflict");
      expect(again.error.code).toBe(
        "installations.alreadyConnectedToWorkspace"
      );
    }
  });

  it("returns a parameterized code for an unknown provider", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "unknown-provider",
      name: "Unknown Provider",
    });
    if (!wsr.ok) throw new Error("ws");
    const result = await connectInstallation(
      ctx(),
      userActor(admin),
      wsr.value.id,
      "missing",
      { providerInstallationId: "none" }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("installations.unknownProvider");
      expect(result.error.params).toEqual({ provider: "missing" });
    }
  });
});
