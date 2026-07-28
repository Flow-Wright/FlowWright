/**
 * the signed-state browser install flow + short-lived checkout
 * credential. The install-state helper is a pure unit; the flow/checkout services
 * run against an in-memory store + a fake provider (with a redirect install URL).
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
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import {
  FakeSourceControlProvider,
  fakeRepository,
} from "../src/source-control/fake-provider.js";
import {
  signInstallState,
  verifyInstallState,
} from "../src/source-control/install-state.js";
import {
  beginInstall,
  beginInstallForInstance,
  completeInstallCallback,
  connectInstallation,
  setInstallationScan,
} from "../src/provider-installations.js";
import {
  linkProjectRepository,
  resolveCheckoutCredential,
} from "../src/repository-links.js";

const SECRET = Buffer.from("install-state-signing-key-0123456789");

describe("install-state (signed)", () => {
  it("round-trips a valid token", () => {
    const token = signInstallState(SECRET, {
      workspaceId: "ws-1",
      actorId: "u-1",
      provider: "github",
      exp: 2000,
      nonce: "n",
    });
    expect(verifyInstallState(SECRET, token, 1000)).toMatchObject({
      workspaceId: "ws-1",
      actorId: "u-1",
      provider: "github",
    });
  });
  it("rejects an expired token", () => {
    const token = signInstallState(SECRET, {
      workspaceId: "ws-1",
      actorId: "u-1",
      provider: "github",
      exp: 500,
      nonce: "n",
    });
    expect(verifyInstallState(SECRET, token, 1000)).toBeNull();
  });
  it("rejects a tampered payload or signature", () => {
    const token = signInstallState(SECRET, {
      workspaceId: "ws-1",
      actorId: "u-1",
      provider: "github",
      exp: 2000,
      nonce: "n",
    });
    const [body, mac] = token.split(".");
    expect(verifyInstallState(SECRET, `${body}x.${mac}`, 1000)).toBeNull();
    expect(verifyInstallState(SECRET, `${body}.${mac}x`, 1000)).toBeNull();
    expect(
      verifyInstallState(
        Buffer.from("a-different-key-aaaaaaaaaaaaaaaaaa"),
        token,
        1000
      )
    ).toBeNull();
  });
});

let dir: string;
let store: RunStore;
let seq = 0;

function registry(): SourceControlProviderRegistry {
  return new SourceControlProviderRegistry([
    new FakeSourceControlProvider({
      installUrlBuilder: (state) =>
        `https://fake.test/install?state=${encodeURIComponent(state)}`,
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
        {
          // An org install: the connect flow must auto-create a workspace for it
          // and discover the pipeline.ts repo, with no opt-in.
          providerInstallationId: "gh-org",
          accountId: "o",
          accountLogin: "Widgets-Inc",
          accountType: "organization",
          repositories: [
            fakeRepository({
              providerRepositoryId: "200",
              owner: "widgets-inc",
              name: "web",
            }),
          ],
          files: { "200": { main: ["pipeline.ts"] } },
        },
      ],
    }),
  ]);
}

function ctx(actor = "tester"): svc.ServiceContext {
  return {
    store,
    logsRoot: join(dir, "runs"),
    env: {},
    now: () => 1000,
    genId: () => `id${++seq}`,
    actor,
    providerRegistry: registry(),
    secretKey: SECRET,
  };
}

const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };
const alice: Principal = { id: "u-alice", name: "alice", role: "member" };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-scm1-"));
  store = await openRunStore(join(dir, "state.db"));
  for (const u of [admin, alice]) {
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

describe("admin-shell install (no workspace context)", () => {
  it("seeds the install with the default workspace and signs auto-scan intent", async () => {
    const def = await store.getWorkspaceBySlug("default");
    expect(def).not.toBeNull();
    const begin = await beginInstallForInstance(ctx(), userActor(admin), "fake");
    expect(begin.ok).toBe(true);
    if (!begin.ok) return;
    const payload = verifyInstallState(SECRET, new URL(begin.value.url).searchParams.get("state")!, 1000);
    expect(payload?.workspaceId).toBe(def!.id);
    expect(payload?.autoScan).toBe(true);
  });
});

describe("browser install flow", () => {
  it("begins an install (admin) and completes it via the signed callback", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "flow",
      name: "Flow",
    });
    if (!wsr.ok) throw new Error("ws");

    const begin = await beginInstall(
      ctx(),
      userActor(admin),
      wsr.value.id,
      "fake"
    );
    expect(begin.ok).toBe(true);
    if (!begin.ok) return;
    const state = new URL(begin.value.url).searchParams.get("state")!;
    expect(verifyInstallState(SECRET, state, 1000)?.workspaceId).toBe(
      wsr.value.id
    );

    // GitHub would redirect back with installation_id + state.
    const done = await completeInstallCallback(ctx(), {
      provider: "fake",
      installationId: "gh-a",
      state,
    });
    expect(done.ok).toBe(true);
    if (done.ok) expect(done.value.slug).toBe("flow");
    const installs = await store.listWorkspaceInstallations(wsr.value.id);
    expect(installs.map((i) => i.providerInstallationId)).toEqual(["gh-a"]);
  });

  it("auto-creates an org workspace with discovered pipeline projects (no opt-in)", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "flow",
      name: "Flow",
    });
    if (!wsr.ok) throw new Error("ws");

    const begin = await beginInstall(
      ctx(),
      userActor(admin),
      wsr.value.id,
      "fake"
    );
    if (!begin.ok) throw new Error("begin");
    const state = new URL(begin.value.url).searchParams.get("state")!;
    const done = await completeInstallCallback(ctx(), {
      provider: "fake",
      installationId: "gh-org",
      state,
    });
    expect(done.ok).toBe(true);

    // A workspace named after the org exists, distinct from the one we began from.
    const orgWs = await store.getWorkspaceBySlug("widgets-inc");
    expect(orgWs).not.toBeNull();
    if (done.ok) expect(done.value.slug).toBe("widgets-inc");
    // The connecting admin was granted access to it.
    expect(
      await store.getWorkspaceMember(orgWs!.id, admin.id)
    ).not.toBeNull();
    // The installation landed in the org workspace, not the one we began from.
    expect(await store.listWorkspaceInstallations(wsr.value.id)).toEqual([]);
    const orgInstalls = await store.listWorkspaceInstallations(orgWs!.id);
    expect(orgInstalls).toHaveLength(1);
    expect(orgInstalls[0]?.autoScanEnabled).toBe(true);
    // The pipeline.ts repo was discovered as a managed project.
    const projects = await store.listWorkspaceProjects(orgWs!.id);
    expect(projects.length).toBeGreaterThan(0);
  });

  it("rejects begin for a non-admin and a callback with a bad state", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "flow2",
      name: "Flow2",
    });
    if (!wsr.ok) throw new Error("ws");
    await store.setWorkspaceMember({
      workspaceId: wsr.value.id,
      userId: alice.id,
      role: "workspace_member",
      createdAt: 1,
    });

    const member = await beginInstall(
      ctx(),
      userActor(alice),
      wsr.value.id,
      "fake"
    );
    expect(member.ok).toBe(false);
    if (!member.ok) expect(member.error.kind).toBe("forbidden");

    const bad = await completeInstallCallback(ctx(), {
      provider: "fake",
      installationId: "gh-a",
      state: "not-a-valid-state",
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.kind).toBe("unauthorized");
      expect(bad.error.code).toBe("installations.invalidState");
    }
  });
});

describe("checkout credential resolve", () => {
  it("mints a short-lived credential for a linked project (never persisted)", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "co",
      name: "CO",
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
    const duplicateLink = await linkProjectRepository(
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
    expect(duplicateLink.ok).toBe(false);
    if (!duplicateLink.ok)
      expect(duplicateLink.error.code).toBe(
        "repositoryLinks.projectAlreadyLinked"
      );

    const cred = await resolveCheckoutCredential(
      ctx(),
      userActor(admin),
      wsr.value.id,
      project.value.id,
      "deadbeef"
    );
    expect(cred.ok).toBe(true);
    if (cred.ok) {
      expect(cred.value.token).toContain("fake-checkout-token");
      expect(cred.value.username).toBe("x-access-token");
    }
  });

  it("fails when the project has no repository link", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, {
      slug: "co2",
      name: "CO2",
    });
    if (!wsr.ok) throw new Error("ws");
    const project = await svc.createProject(ctx(), {
      name: "unlinked",
      repo: "r",
      workspaceId: wsr.value.id,
    });
    if (!project.ok) throw new Error("proj");
    const cred = await resolveCheckoutCredential(
      ctx(),
      userActor(admin),
      wsr.value.id,
      project.value.id
    );
    expect(cred.ok).toBe(false);
    if (!cred.ok) expect(cred.error.kind).toBe("not_found");
  });
});

describe("scan configuration", () => {
  it("keeps a branch filter the caller didn't send", async () => {
    const wsr = await ws.createWorkspace(ctx(), admin, { slug: "bf", name: "BF" });
    if (!wsr.ok) throw new Error("ws");
    const inst = await connectInstallation(ctx(), userActor(admin), wsr.value.id, "fake", { providerInstallationId: "gh-a" }, { autoScan: true, branchFilter: "release/*" });
    if (!inst.ok) throw new Error("inst");
    expect((await store.getProviderInstallation(inst.value.id))?.branchFilter).toBe("release/*");

    // The scan toggles send only the flag they changed. Coercing an absent
    // branchFilter to null wiped a filter with no UI to restore it.
    // An org install is rebound to its own workspace, so use the one it reports.
    const owner = (await store.getProviderInstallation(inst.value.id))!.workspaceId;
    const res = await setInstallationScan(ctx(), userActor(admin), owner, inst.value.id, { autoScanEnabled: true, pipelinePath: null, syncMembers: true });
    expect(res.ok).toBe(true);
    expect((await store.getProviderInstallation(inst.value.id))?.branchFilter).toBe("release/*");

    // An explicit null still clears it.
    await setInstallationScan(ctx(), userActor(admin), owner, inst.value.id, { autoScanEnabled: true, pipelinePath: null, branchFilter: null });
    expect((await store.getProviderInstallation(inst.value.id))?.branchFilter).toBeNull();
  });
});
