/**
 * operability: installation reconciliation (permission drift +
 * suspended/degraded health + re-sync), controlled delivery replay (idempotent),
 * and single-use install-state nonces. Offline over an in-memory store + fakes.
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
  type NormalizedInstallation,
} from "../src/source-control/provider-adapter.js";
import {
  FakeSourceControlProvider,
  fakeRepository,
} from "../src/source-control/fake-provider.js";
import { connectInstallation } from "../src/provider-installations.js";
import {
  linkProjectRepository,
  setProjectTriggerPolicy,
} from "../src/repository-links.js";
import { reconcileInstallation } from "../src/source-control/installation-reconciler.js";
import { replayDelivery } from "../src/provider-deliveries.js";
import { signInstallState } from "../src/source-control/install-state.js";
import { completeInstallCallback } from "../src/provider-installations.js";
import { consumeSourceControlEvent } from "../src/provider-events.js";
import type { SourceControlEvent } from "../src/source-control/provider-adapter.js";

let dir: string;
let store: RunStore;
let seq = 0;
let fake: FakeSourceControlProvider;
const SECRET = Buffer.alloc(32, 3);
const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };

function newFake(): FakeSourceControlProvider {
  return new FakeSourceControlProvider({
    installUrlBuilder: (s) => `https://fake.test/install?state=${s}`,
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
        ],
      },
    ],
  });
}

function ctx(): svc.ServiceContext {
  return {
    store,
    logsRoot: join(dir, "runs"),
    env: {},
    now: () => 1000,
    genId: () => `id${++seq}`,
    actor: "tester",
    providerRegistry: new SourceControlProviderRegistry([fake]),
    secretKey: SECRET,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-scm5-"));
  store = await openRunStore(join(dir, "state.db"));
  fake = newFake();
  await store.addUser({
    id: admin.id,
    name: admin.name,
    tokenHash: "th",
    role: admin.role,
    createdAt: 0,
    email: null,
    passwordHash: null,
    forcePasswordChange: false,
  });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

async function connect(): Promise<{
  workspaceId: string;
  installationId: string;
}> {
  const wsr = await ws.createWorkspace(ctx(), admin, {
    slug: "team",
    name: "Team",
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
  return { workspaceId: wsr.value.id, installationId: inst.value.id };
}

describe("installation reconciliation", () => {
  it("marks an installation degraded when refresh throws, and back to active on recovery", async () => {
    const { installationId } = await connect();
    fake.refreshBehavior = () => {
      throw new Error("provider unreachable");
    };
    await reconcileInstallation(
      ctx(),
      (await store.getProviderInstallation(installationId))!
    );
    expect((await store.getProviderInstallation(installationId))?.state).toBe(
      "degraded"
    );

    fake.refreshBehavior = undefined; // recovers
    await reconcileInstallation(
      ctx(),
      (await store.getProviderInstallation(installationId))!
    );
    expect((await store.getProviderInstallation(installationId))?.state).toBe(
      "active"
    );
  });

  it("applies a suspended state the adapter reports and skips re-sync", async () => {
    const { installationId } = await connect();
    fake.refreshBehavior = (id): NormalizedInstallation => ({
      providerInstallationId: id,
      accountId: "a",
      accountLogin: "acme",
      accountType: "organization",
      baseUrl: null,
      repositorySelection: "selected",
      permissions: { contents: "read" },
      state: "suspended",
    });
    await reconcileInstallation(
      ctx(),
      (await store.getProviderInstallation(installationId))!
    );
    expect((await store.getProviderInstallation(installationId))?.state).toBe(
      "suspended"
    );
  });

  it("reconciles an installation whose configId differs from the provider name (admin app)", async () => {
    // An admin-created app registers under a generated config id (e.g. "srv-x"), distinct from the
    // provider name ("fake"). Passing the provider name to registry.get used to throw + crash the tick.
    const reg = new SourceControlProviderRegistry();
    reg.register(fake, "srv-x");
    const c = (): svc.ServiceContext => ({ ...ctx(), providerRegistry: reg });
    const wsr = await ws.createWorkspace(c(), admin, { slug: "adminapp", name: "AdminApp" });
    if (!wsr.ok) throw new Error("ws");
    const inst = await connectInstallation(c(), userActor(admin), wsr.value.id, "srv-x", { providerInstallationId: "gh-a" });
    if (!inst.ok) throw new Error("inst");
    const row = (await store.getProviderInstallation(inst.value.id))!;
    expect(row.configId).toBe("srv-x");
    expect(row.provider).toBe("fake");
    // Must not throw (previously: registry.get("fake") → provider_unavailable → process crash).
    await expect(reconcileInstallation(c(), row)).resolves.toBeUndefined();
    expect((await store.getProviderInstallation(inst.value.id))?.state).toBe("active");
  });

  it("re-syncs repositories on a healthy refresh (removed access drops repos)", async () => {
    const { installationId } = await connect();
    expect(await store.countInstallationRepositories(installationId)).toBe(1);
    fake.seed({
      providerInstallationId: "gh-a",
      accountId: "a",
      accountLogin: "acme",
      repositories: [],
    }); // access removed
    await reconcileInstallation(
      ctx(),
      (await store.getProviderInstallation(installationId))!
    );
    expect(await store.countInstallationRepositories(installationId)).toBe(0);
  });
});

function event(installationId: string, deliveryId: string): SourceControlEvent {
  return {
    provider: "fake",
    installationId,
    repositoryId: "100",
    deliveryId,
    type: "push",
    ref: "refs/heads/main",
    sha: "abc",
    headRef: "main",
    sender: { id: "s", login: "d" },
    fork: false,
    receivedAt: "2026-07-04T00:00:00Z",
  };
}

describe("controlled delivery replay", () => {
  it("replays a processed delivery without creating a second run (idempotent)", async () => {
    const { workspaceId, installationId } = await connect();
    const project = await svc.createProject(ctx(), {
      name: "linked",
      repo: "r",
      workspaceId,
    });
    if (!project.ok) throw new Error("proj");
    const link = await linkProjectRepository(
      ctx(),
      userActor(admin),
      workspaceId,
      project.value.id,
      {
        installationId,
        providerRepositoryId: "100",
        pipelinePath: "pipeline.ts",
      }
    );
    if (!link.ok) throw new Error("link");
    await setProjectTriggerPolicy(
      ctx(),
      userActor(admin),
      workspaceId,
      project.value.id,
      { push: { branches: ["main"] } }
    );

    // Persist a processed delivery whose run already exists.
    await consumeSourceControlEvent(ctx(), event(installationId, "del-1"));
    expect(await store.countQueued()).toBe(1);
    await store.insertProviderDelivery({
      id: "d1",
      installationId,
      provider: "fake",
      providerDeliveryId: "del-1",
      eventType: "push",
      signatureValid: true,
      status: "processed",
      receivedAt: 1000,
      event: event(installationId, "del-1"),
    });

    const replayed = await replayDelivery(
      ctx(),
      userActor(admin),
      workspaceId,
      "d1"
    );
    expect(replayed.ok).toBe(true);
    expect(await store.countQueued()).toBe(1); // no duplicate run
  });

  it("returns a stable code when a delivery has no stored event", async () => {
    const { workspaceId, installationId } = await connect();
    await store.insertProviderDelivery({
      id: "d-empty",
      installationId,
      provider: "fake",
      providerDeliveryId: "del-empty",
      eventType: "push",
      signatureValid: true,
      status: "failed",
      receivedAt: 1000,
    });

    const replayed = await replayDelivery(
      ctx(),
      userActor(admin),
      workspaceId,
      "d-empty"
    );
    expect(replayed.ok).toBe(false);
    if (!replayed.ok)
      expect(replayed.error.code).toBe("deliveries.noStoredEvent");
  });
});

describe("single-use install-state nonce", () => {
  it("rejects a replayed callback with the same signed state", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "nonce",
      name: "Nonce",
    });
    if (!wsr.ok) throw new Error("ws");
    const state = signInstallState(SECRET, {
      workspaceId: wsr.value.id,
      actorId: admin.id,
      provider: "fake",
      exp: 100000,
      nonce: "n1",
    });
    const first = await completeInstallCallback(ctx(), {
      provider: "fake",
      installationId: "gh-a",
      state,
    });
    expect(first.ok).toBe(true);
    const second = await completeInstallCallback(ctx(), {
      provider: "fake",
      installationId: "gh-a",
      state,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.kind).toBe("unauthorized");
      expect(second.error.code).toBe("installations.stateAlreadyUsed");
    }
  });
});
