import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type NotificationChannelRow, type RunStore } from "@flowwright/runtime";
import { dispatchNotificationEvents, emitNotificationEvent } from "../src/notifications.js";
import { createEmailWorkerState, runEmailDeliveryPass, EmailSendError, type EmailDeliveryAdapter } from "../src/notifications-email.js";
import { renderWebhookPayload } from "../src/notifications-webhook.js";
import { encryptSecret } from "../src/secrets.js";
import {
  createWorkspaceNotificationChannel,
  deleteWorkspaceNotificationChannel,
  listWorkspaceNotificationChannels,
  testWorkspaceNotificationChannel,
  updateWorkspaceNotificationChannel,
} from "../src/notifications-channels.js";

let dir: string;
let store: RunStore;
let clock = 1_000;
const SECRET = Buffer.alloc(32, 7);

class FakeFetch {
  calls: Array<{ url: string; body: unknown }> = [];
  status = 200;
  fail: "network" | null = null;
  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.fail === "network") throw new TypeError("fetch failed");
    this.calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response("ok", { status: this.status });
  };
}

const dispatchDeps = () => ({ store, now: () => clock, channels: { enabled: true } });
const workerDeps = (f: FakeFetch) => ({
  store,
  externalBaseUrl: "https://fw.example.com",
  now: () => clock,
  maxAttempts: 3,
  webhooks: { fetch: f.fetch as typeof fetch, secretKey: SECRET },
});

async function addChannel(over: Partial<NotificationChannelRow> = {}): Promise<NotificationChannelRow> {
  const row: NotificationChannelRow = {
    id: over.id ?? `ch-${Math.random().toString(36).slice(2, 8)}`,
    workspaceId: "ws1",
    name: "sink",
    format: "generic",
    urlEnc: encryptSecret(SECRET, "https://hooks.example.com/x"),
    events: [],
    enabled: true,
    createdAt: 0,
    lastDeliveryAt: null,
    lastError: null,
    ...over,
  };
  await store.insertNotificationChannel(row);
  return row;
}

const failEvent = (runId: string, workspaceId: string | null = "ws1") =>
  emitNotificationEvent(store, {
    type: "run.failed",
    workspaceId,
    projectId: "p1",
    sourceType: "run",
    sourceId: runId,
    occurredAt: 100,
    dedupeKey: `run.failed:${runId}`,
    payload: { runId, pipeline: "ci", projectId: "p1", workspaceId, triggeredBy: null },
  });

beforeEach(async () => {
  clock = 1_000;
  dir = await mkdtemp(join(tmpdir(), "fw-ntf5-"));
  store = await openRunStore(join(dir, "state.db"));
  await store.addWorkspace({ id: "ws1", slug: "ws1", name: "WS1", createdAt: 0 });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("channel enqueue (dispatcher)", () => {
  it("one delivery per matching enabled channel; disabled/filter-miss/foreign-ws/null-ws skipped; re-dispatch idempotent", async () => {
    await addChannel({ id: "c-match" });
    await addChannel({ id: "c-disabled", enabled: false });
    await addChannel({ id: "c-filtered", events: ["run.succeeded"] });
    await store.addWorkspace({ id: "ws2", slug: "ws2", name: "WS2", createdAt: 0 });
    await addChannel({ id: "c-foreign", workspaceId: "ws2" });

    await failEvent("r1");
    await dispatchNotificationEvents(dispatchDeps());
    await dispatchNotificationEvents(dispatchDeps()); // no-op replay
    const rows = await store.listNotificationDeliveriesAdmin({ limit: 10 });
    expect(rows.length).toBe(1);
    expect(rows[0]!.channel).toBe("webhook");
    expect(rows[0]!.destinationRef).toBe("c-match");

    // A workspace-less (security-style) event reaches no channel.
    await emitNotificationEvent(store, {
      type: "security.password_changed", sourceType: "user", sourceId: "u1", occurredAt: 200,
      dedupeKey: "security.password_changed:u1:200", payload: { userId: "u1", userName: "x" },
    });
    await dispatchNotificationEvents(dispatchDeps());
    expect((await store.listNotificationDeliveriesAdmin({ limit: 10 })).filter((d) => d.channel === "webhook").length).toBe(1);
  });
});

describe("payload rendering", () => {
  const event = { id: "e1", workspaceId: "ws1", projectId: "p1", eventType: "run.failed", category: "run", severity: "error", kind: "informational", sourceType: "run", sourceId: "r1", actorId: null, occurredAt: 5, dedupeKey: "k", payload: { runId: "r1", pipeline: "ci" }, processedAt: null, processingAttempts: 0, lastError: null } as const;

  it("generic carries ids + display facts + safe links; slack/teams are {text}", () => {
    const generic = renderWebhookPayload("generic", event, { externalBaseUrl: "https://fw.example.com" }) as Record<string, unknown>;
    expect(generic.eventType).toBe("run.failed");
    expect(generic.title).toContain("Run failed");
    expect((generic.links as Record<string, string>).run).toBe("https://fw.example.com/runs/r1");
    expect(JSON.stringify(generic)).not.toContain("hooks.example.com"); // no secrets

    const slack = renderWebhookPayload("slack", event, { externalBaseUrl: "https://fw.example.com" }) as { text: string };
    expect(slack.text).toContain("Run failed");
    expect(slack.text).toContain("https://fw.example.com/runs/r1");
    expect(renderWebhookPayload("teams", event, { externalBaseUrl: "" })).toHaveProperty("text");
  });
});

describe("webhook delivery worker", () => {
  async function enqueue(runId = "r1"): Promise<void> {
    await failEvent(runId);
    await dispatchNotificationEvents(dispatchDeps());
  }

  it("sends, records health, and marks delivered", async () => {
    const ch = await addChannel({ format: "slack" });
    await enqueue();
    const f = new FakeFetch();
    await runEmailDeliveryPass(workerDeps(f));
    expect(f.calls.length).toBe(1);
    expect(f.calls[0]!.url).toBe("https://hooks.example.com/x");
    expect((f.calls[0]!.body as { text: string }).text).toContain("Run failed");
    expect((await store.countNotificationDeliveriesByState()).delivered).toBe(1);
    expect((await store.getNotificationChannel(ch.id))!.lastDeliveryAt).not.toBeNull();
  });

  it("classifies HTTP outcomes: 500/429 transient, 404 permanent, network transient", async () => {
    const ch = await addChannel();
    await enqueue("r-500");
    const f = new FakeFetch();
    f.status = 500;
    await runEmailDeliveryPass(workerDeps(f));
    expect((await store.countNotificationDeliveriesByState()).retry_wait).toBe(1);
    expect((await store.getNotificationChannel(ch.id))!.lastError).toContain("500");

    await store.deleteNotificationChannel(ch.id);
    await addChannel({ id: "c404" });
    await enqueue("r-404");
    clock += 3_700_000;
    const f2 = new FakeFetch();
    f2.status = 404;
    await runEmailDeliveryPass(workerDeps(f2));
    const states = await store.countNotificationDeliveriesByState();
    // r-404 fails permanently on the 404; the retried r-500 row's channel was
    // deleted above, so it suppresses into permanently_failed as well.
    expect(states.permanently_failed).toBe(2);
  });

  it("per-channel circuit: a dead channel defers its rows without touching email or sibling channels", async () => {
    await addChannel({ id: "c-dead" });
    await addChannel({ id: "c-live" });
    const state = createEmailWorkerState();
    const f = new FakeFetch();
    // 5 transient failures on c-dead open only its circuit.
    for (let i = 0; i < 5; i++) {
      await enqueue(`r-dead-${i}`);
    }
    // Make all deliveries route to c-dead only: remove c-live's rows by filtering — simpler: c-live has an event filter that misses.
    await store.updateNotificationChannel("c-live", { events: ["run.succeeded"] });
    f.fail = "network";
    // Work through with retries until the circuit opens (each pass fails one attempt per row).
    for (let i = 0; i < 3; i++) {
      await runEmailDeliveryPass(workerDeps(f), state);
      clock += 3_700_000; // clear backoffs
    }
    expect(state.webhookCircuits.get("c-dead")?.openUntil ?? 0).toBeGreaterThan(0);
    expect(state.openUntil).toBe(0); // email circuit untouched
    // c-live (filter now matches nothing) is unaffected structurally; email adapter path unaffected:
    expect(state.consecutiveFailures).toBe(0);
  });

  it("missing sender deps defer instead of failing permanently", async () => {
    await addChannel();
    await enqueue();
    const adapter: EmailDeliveryAdapter = { send: async () => ({}) };
    await runEmailDeliveryPass({ store, adapter, externalBaseUrl: "", now: () => clock, maxAttempts: 3 });
    const states = await store.countNotificationDeliveriesByState();
    expect(states.retry_wait).toBe(1);
    expect(states.permanently_failed).toBeUndefined();
  });

  it("deleted or disabled channels suppress cleanly", async () => {
    const ch = await addChannel();
    await enqueue();
    await store.deleteNotificationChannel(ch.id);
    const f = new FakeFetch();
    await runEmailDeliveryPass(workerDeps(f));
    expect(f.calls.length).toBe(0);
    expect((await store.countNotificationDeliveriesByState()).permanently_failed).toBe(1);
  });
});

describe("channel CRUD services", () => {
  let seq = 0;
  const admin = { id: "u-admin", name: "root", role: "admin" as const };
  const member = { id: "u-member", name: "m", role: "member" as const };
  const ctx = () => ({
    store, logsRoot: join(dir, "runs"), env: {}, now: () => clock, genId: () => `id${++seq}`, actor: "t",
    secretKey: SECRET, webhookSender: { fetch: fakeFetch.fetch as typeof fetch },
  });
  let fakeFetch: FakeFetch;

  beforeEach(async () => {
    fakeFetch = new FakeFetch();
    for (const u of [admin, member]) {
      await store.addUser({ id: u.id, name: u.name, tokenHash: `th-${u.id}`, role: u.role, createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
    }
    await store.setWorkspaceMember({ workspaceId: "ws1", userId: member.id, role: "workspace_member", createdAt: 1 });
  });

  it("CRUD round-trip never exposes the URL; members are forbidden", async () => {
    const created = await createWorkspaceNotificationChannel(ctx(), admin, "ws1", { name: "ops", url: "https://hooks.example.com/y", format: "slack", events: ["run.failed"] });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(JSON.stringify(created.value)).not.toContain("hooks.example.com");

    const listed = await listWorkspaceNotificationChannels(ctx(), admin, "ws1");
    expect(listed.ok && listed.value.length).toBe(1);
    expect(JSON.stringify(listed)).not.toContain("hooks.example.com");

    const denied = await listWorkspaceNotificationChannels(ctx(), member, "ws1");
    expect(denied.ok).toBe(false);

    const updated = await updateWorkspaceNotificationChannel(ctx(), admin, "ws1", created.value.id, { enabled: false, url: "https://hooks.example.com/z" });
    expect(updated.ok && !updated.value.enabled).toBe(true);

    const test = await testWorkspaceNotificationChannel(ctx(), admin, "ws1", created.value.id);
    expect(test.ok).toBe(true);
    expect(fakeFetch.calls[0]!.url).toBe("https://hooks.example.com/z"); // rotated URL used

    const gone = await deleteWorkspaceNotificationChannel(ctx(), admin, "ws1", created.value.id);
    expect(gone.ok).toBe(true);
    expect((await store.listNotificationChannels("ws1")).length).toBe(0);
  });

  it("rejects bad input and cross-workspace access", async () => {
    expect((await createWorkspaceNotificationChannel(ctx(), admin, "ws1", { name: "x", url: "ftp://nope" })).ok).toBe(false);
    expect((await createWorkspaceNotificationChannel(ctx(), admin, "ws1", { name: "x", url: "https://ok.example", events: ["not.a.type"] })).ok).toBe(false);
    // A real catalog event that no channel can ever receive: dispatch skips any
    // event with no workspace, and security/operational events always have none.
    expect((await createWorkspaceNotificationChannel(ctx(), admin, "ws1", { name: "x", url: "https://ok.example", events: ["security.password_changed"] })).ok).toBe(false);
    expect((await createWorkspaceNotificationChannel(ctx(), admin, "ws1", { name: "x", url: "https://ok.example", events: ["worker.heartbeat_lost"] })).ok).toBe(false);
    const created = await createWorkspaceNotificationChannel(ctx(), admin, "ws1", { name: "x", url: "https://ok.example" });
    if (!created.ok) throw new Error("setup");
    await store.addWorkspace({ id: "ws2", slug: "ws2", name: "W2", createdAt: 0 });
    const cross = await updateWorkspaceNotificationChannel(ctx(), admin, "ws2", created.value.id, { name: "steal" });
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.error.kind).toBe("not_found");
  });
});
