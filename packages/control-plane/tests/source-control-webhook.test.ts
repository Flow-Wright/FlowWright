/**
 * Durable webhook ingestion: a configured
 * event creates exactly one correctly-scoped run, duplicates create none, and
 * unauthorized events create none. Offline: a fake provider drives verification +
 * normalization over an in-memory store.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import type { Principal } from "../src/auth.js";
import * as svc from "../src/services/index.js";
import * as ws from "../src/workspaces.js";
import { userActor } from "../src/workspace-access.js";
import { SourceControlProviderRegistry, type SourceControlEvent, type VerifiedWebhook } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider, fakeRepository } from "../src/source-control/fake-provider.js";
import { connectInstallation } from "../src/provider-installations.js";
import { linkProjectRepository, setProjectTriggerPolicy } from "../src/repository-links.js";
import { ingestProviderWebhook, processDelivery } from "../src/source-control/webhook-ingest.js";
import { createDeliveryReconciler } from "../src/source-control/delivery-reconciler.js";

let dir: string;
let store: RunStore;
let seq = 0;
let clock = 1000;

/** A fake provider whose webhook verification succeeds when the delivery header
 * is present, and whose event payload is the normalized event JSON directly. */
function registry(): SourceControlProviderRegistry {
  const fake = new FakeSourceControlProvider({
    installations: [{ providerInstallationId: "gh-a", accountId: "a", accountLogin: "acme", repositories: [fakeRepository({ providerRepositoryId: "100", owner: "acme", name: "api" })] }],
    verifyWebhook: (req): VerifiedWebhook | null => {
      const sig = req.headers["x-signature"];
      if (sig !== "valid") return null;
      const delivery = String(req.headers["x-delivery"] ?? "");
      let payload: unknown;
      try {
        payload = JSON.parse(req.rawBody);
      } catch {
        return null;
      }
      return { provider: "fake", deliveryId: delivery, eventType: "push", payload };
    },
  });
  return new SourceControlProviderRegistry([fake]);
}

function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => clock, genId: () => `id${++seq}`, actor: "tester", providerRegistry: registry() };
}

const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };

/** A minimal fake (req, res) pair capturing the written status + body. */
function fakeReqRes(headers: Record<string, string>, rawBody: string): { req: IncomingMessage; res: ServerResponse; result: () => { status: number; body: unknown } } {
  let status = 0;
  let body: unknown;
  const req = { headers } as unknown as IncomingMessage;
  const res = {
    writeHead(s: number) {
      status = s;
      return this;
    },
    end(chunk?: string) {
      if (chunk) body = JSON.parse(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  return { req, res, result: () => ({ status, body }) };
}

/** Build a normalized push event whose payload we hand to the fake verifier. */
function pushEvent(over: Partial<SourceControlEvent> = {}): SourceControlEvent {
  return {
    provider: "fake",
    installationId: "gh-a", // provider installation id; ingest maps it to the local id
    repositoryId: "100",
    deliveryId: "will-be-overridden",
    type: "push",
    ref: "refs/heads/main",
    sha: "abc123",
    headRef: "main",
    sender: { id: "s1", login: "dev" },
    fork: false,
    receivedAt: "2026-07-03T00:00:00Z",
    ...over,
  };
}

async function setupLinkedProject(): Promise<{ workspaceId: string; projectId: string }> {
  const wsr = await ws.createWorkspace(ctx(), admin, { slug: "hooks", name: "Hooks" });
  if (!wsr.ok) throw new Error("ws");
  const inst = await connectInstallation(ctx(), userActor(admin), wsr.value.id, "fake", { providerInstallationId: "gh-a" });
  if (!inst.ok) throw new Error("inst");
  const project = await svc.createProject(ctx(), { name: "linked", repo: "r", workspaceId: wsr.value.id });
  if (!project.ok) throw new Error("proj");
  const link = await linkProjectRepository(ctx(), userActor(admin), wsr.value.id, project.value.id, { installationId: inst.value.id, providerRepositoryId: "100", pipelinePath: "pipeline.ts" });
  if (!link.ok) throw new Error("link");
  const trig = await setProjectTriggerPolicy(ctx(), userActor(admin), wsr.value.id, project.value.id, { push: { branches: ["main"] } });
  if (!trig.ok) throw new Error("trig");
  return { workspaceId: wsr.value.id, projectId: project.value.id };
}

async function deliver(deliveryId: string, event: SourceControlEvent, signature = "valid"): Promise<{ status: number; body: unknown }> {
  const rawBody = JSON.stringify({ ...event, deliveryId });
  const { req, res, result } = fakeReqRes({ "x-signature": signature, "x-delivery": deliveryId }, rawBody);
  await ingestProviderWebhook(req, rawBody, res, { ctx: ctx() }, "fake");
  return result();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-hook-"));
  store = await openRunStore(join(dir, "state.db"));
  clock = 1000;
  await store.addUser({ id: admin.id, name: admin.name, tokenHash: "th", role: admin.role, createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("webhook ingestion", () => {
  it("creates exactly one run for a configured event", async () => {
    const { projectId } = await setupLinkedProject();
    const before = await store.countQueued();
    const r = await deliver("del-1", pushEvent());
    expect(r.status).toBe(202);
    // processing is inline (awaited via the fire-and-forget promise) — settle it.
    await new Promise((res) => setImmediate(res));
    expect(await store.countQueued()).toBe(before + 1);
    const runs = await store.listProjectRuns(projectId, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.source?.deliveryId).toBe("del-1");
    expect(runs[0]?.gitSha).toBe("abc123");
  });

  it("does not create a second run for a duplicate delivery id", async () => {
    await setupLinkedProject();
    await deliver("del-dup", pushEvent());
    await new Promise((res) => setImmediate(res));
    const r2 = await deliver("del-dup", pushEvent());
    expect(r2.body).toMatchObject({ duplicate: true });
    await new Promise((res) => setImmediate(res));
    expect(await store.countQueued()).toBe(1);
  });

  it("rejects an unauthorized (bad signature) event with 401 and creates nothing", async () => {
    await setupLinkedProject();
    const r = await deliver("del-bad", pushEvent(), "invalid");
    expect(r.status).toBe(401);
    await new Promise((res) => setImmediate(res));
    expect(await store.countQueued()).toBe(0);
    expect(await store.getProviderDeliveryByProviderId("fake", "del-bad")).toBeNull();
  });

  it("skips (no run) a fork event and a branch that does not match the policy", async () => {
    await setupLinkedProject();
    await deliver("del-fork", pushEvent({ fork: true }));
    await deliver("del-branch", pushEvent({ ref: "refs/heads/dev", headRef: "dev" }));
    await new Promise((res) => setImmediate(res));
    expect(await store.countQueued()).toBe(0);
  });
});

describe("delivery reconciler + retry", () => {
  it("re-drives a stuck `received` delivery from its stored event", async () => {
    const { projectId } = await setupLinkedProject();
    // Persist a `received` delivery directly (simulating a crash before processing).
    const event = { ...pushEvent(), deliveryId: "del-stuck", installationId: (await store.findInstallationByProviderInstallationId("fake", "gh-a"))!.id };
    await store.insertProviderDelivery({ id: "d-stuck", installationId: event.installationId, provider: "fake", providerDeliveryId: "del-stuck", eventType: "push", signatureValid: true, status: "received", receivedAt: clock, event });
    expect(await store.countQueued()).toBe(0);

    clock += 60_000; // move past the grace window
    const reconciler = createDeliveryReconciler({ ctx: ctx() });
    await reconciler.tick(clock);

    expect(await store.countQueued()).toBe(1);
    expect((await store.getProviderDelivery("d-stuck"))?.status).toBe("processed");
    expect((await store.listProjectRuns(projectId, 10)).length).toBe(1);
  });

  it("processDelivery is idempotent (a processed delivery is a noop)", async () => {
    await setupLinkedProject();
    await deliver("del-idem", pushEvent());
    await new Promise((res) => setImmediate(res));
    const d = await store.getProviderDeliveryByProviderId("fake", "del-idem");
    expect(d?.status).toBe("processed");
    await processDelivery(ctx(), d!.id); // second run must not create another run
    expect(await store.countQueued()).toBe(1);
  });
});
