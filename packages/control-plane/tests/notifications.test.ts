import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import {
  dispatchNotificationEvents,
  emitNotificationEvent,
  resolveRecipients,
  withNotificationOutbox,
} from "../src/notifications.js";

let dir: string;
let store: RunStore;

async function addUser(id: string, name: string, kind: "human" | "service" = "human"): Promise<void> {
  await store.addUser({ id, name, tokenHash: `th-${id}`, role: "member", createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false, ...(kind === "service" ? { kind } : {}) });
}

async function member(workspaceId: string, userId: string, role = "workspace_member"): Promise<void> {
  await store.setWorkspaceMember({ workspaceId, userId, role, createdAt: 1 });
}

const deps = () => ({ store, now: () => 1_000 });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-ntf-"));
  store = await openRunStore(join(dir, "state.db"));
  await store.addWorkspace({ id: "ws1", slug: "ws1", name: "WS1", createdAt: 0 });
  await addUser("u1", "alice");
  await addUser("u2", "bob");
  await addUser("svc1", "robot", "service");
  await member("ws1", "u1");
  await member("ws1", "u2");
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

async function subscribe(userId: string, resourceType: string, resourceId: string, eventFilter: string[] = []): Promise<void> {
  await store.insertNotificationSubscription({ id: `sub-${userId}-${resourceId}`, userId, workspaceId: "ws1", resourceType, resourceId, eventFilter, createdAt: 0 });
}

const runFailedEvent = () =>
  emitNotificationEvent(store, {
    type: "run.failed",
    workspaceId: "ws1",
    projectId: "p1",
    sourceType: "run",
    sourceId: "r1",
    occurredAt: 100,
    dedupeKey: "run.failed:r1",
    payload: { runId: "r1", pipeline: "ci", projectId: "p1", workspaceId: "ws1", triggeredBy: "alice" },
  });

describe("outbox idempotency", () => {
  it("emitting the same event twice stores one outbox row and one notification per user", async () => {
    await subscribe("u2", "project", "p1");
    expect(await runFailedEvent()).toBe(true);
    expect(await runFailedEvent()).toBe(false); // dedupe_key conflict
    await dispatchNotificationEvents(deps());
    await dispatchNotificationEvents(deps()); // a second pass is a no-op
    const u2 = await store.listNotifications("u2");
    expect(u2.length).toBe(1);
    const u1 = await store.listNotifications("u1"); // initiator (triggeredBy alice)
    expect(u1.length).toBe(1);
  });

  it("re-inserting notifications for a processed event creates no duplicates", async () => {
    await subscribe("u2", "project", "p1");
    await runFailedEvent();
    await dispatchNotificationEvents(deps());
    const events = await store.listUnprocessedNotificationEvents(10);
    expect(events.length).toBe(0);
    // Simulate a crashed dispatcher retrying: force the event unprocessed again.
    const before = (await store.listNotifications("u2")).length;
    await store.insertNotifications([
      {
        id: "dup",
        eventId: (await store.listNotifications("u2"))[0]!.eventId,
        userId: "u2",
        workspaceId: "ws1",
        projectId: "p1",
        titleKey: "t",
        bodyKey: "b",
        renderData: {},
        severity: "error",
        kind: "informational",
        actionType: null,
        actionTarget: null,
        createdAt: 2,
        readAt: null,
        resolvedAt: null,
        archivedAt: null,
        expiresAt: null,
      },
    ]);
    expect((await store.listNotifications("u2")).length).toBe(before);
  });
});

describe("recipient rules", () => {
  it("service accounts are never recipients", async () => {
    await member("ws1", "svc1", "workspace_admin");
    await emitNotificationEvent(store, {
      type: "workspace.member.added",
      workspaceId: "ws1",
      sourceType: "workspace",
      sourceId: "ws1",
      occurredAt: 100,
      dedupeKey: "workspace.member.added:ws1:u2:100",
      payload: { userId: "u2", userName: "bob", role: "workspace_member", workspaceId: "ws1" },
    });
    await dispatchNotificationEvents(deps());
    expect((await store.listNotifications("svc1")).length).toBe(0);
    expect((await store.listNotifications("u2")).length).toBe(1); // affected user
  });

  it("membership events reach the affected user and workspace admins only", async () => {
    await member("ws1", "u1", "workspace_admin");
    await emitNotificationEvent(store, {
      type: "workspace.member.role_changed",
      workspaceId: "ws1",
      sourceType: "workspace",
      sourceId: "ws1",
      occurredAt: 101,
      dedupeKey: "workspace.member.role_changed:ws1:u2:101",
      payload: { userId: "u2", userName: "bob", role: "workspace_admin", workspaceId: "ws1" },
    });
    await dispatchNotificationEvents(deps());
    expect((await store.listNotifications("u1")).length).toBe(1); // admin
    expect((await store.listNotifications("u2")).length).toBe(1); // affected
  });

  it("security events reach the affected user regardless of workspace and prefs", async () => {
    await store.replaceNotificationPreferences("u2", undefined, [
      { userId: "u2", workspaceId: "", category: "security", eventType: "", inAppMode: "disabled", emailMode: "default", updatedAt: 0 },
    ]);
    await emitNotificationEvent(store, {
      type: "security.password_changed",
      sourceType: "user",
      sourceId: "u2",
      occurredAt: 102,
      dedupeKey: "security.password_changed:u2:102",
      payload: { userId: "u2", userName: "bob" },
    });
    await dispatchNotificationEvents(deps());
    expect((await store.listNotifications("u2")).length).toBe(1);
  });

  it("workspace isolation: a member of another workspace is not notified", async () => {
    await store.addWorkspace({ id: "ws2", slug: "ws2", name: "WS2", createdAt: 0 });
    await addUser("u3", "carol");
    await member("ws2", "u3", "workspace_admin");
    await emitNotificationEvent(store, {
      type: "workspace.member.added",
      workspaceId: "ws1",
      sourceType: "workspace",
      sourceId: "ws1",
      occurredAt: 103,
      dedupeKey: "workspace.member.added:ws1:u1:103",
      payload: { userId: "u1", userName: "alice", role: "workspace_member", workspaceId: "ws1" },
    });
    await dispatchNotificationEvents(deps());
    expect((await store.listNotifications("u3")).length).toBe(0);
  });
});

describe("preferences precedence", () => {
  const baseEvent = (overrides: Partial<Parameters<typeof resolveRecipients>[0]["event"]> = {}) => ({
    id: "e1",
    workspaceId: "ws1",
    projectId: "p1",
    eventType: "run.failed",
    category: "run",
    severity: "error",
    kind: "informational",
    sourceType: "run",
    sourceId: "r1",
    actorId: null,
    occurredAt: 1,
    dedupeKey: "k",
    payload: { runId: "r1" },
    processedAt: null,
    processingAttempts: 0,
    lastError: null,
    ...overrides,
  });
  const humans = [{ userId: "u1", role: "workspace_member", kind: "human" as const }];
  const sub = { id: "s1", userId: "u1", workspaceId: "ws1", resourceType: "project", resourceId: "p1", eventFilter: [], createdAt: 0 };
  const pref = (userId: string, workspaceId: string, eventType: string, inAppMode: string) => ({
    userId, workspaceId, category: "run", eventType, inAppMode, emailMode: "default", updatedAt: 0,
  });

  it("user pref overrides workspace default; workspace default overrides instance default", () => {
    // Instance default: run.failed → on.
    expect(resolveRecipients({ event: baseEvent(), members: humans, subscriptions: [sub], prefs: [] }).length).toBe(1);
    // Workspace default ('*') disables it.
    expect(resolveRecipients({ event: baseEvent(), members: humans, subscriptions: [sub], prefs: [pref("*", "ws1", "", "disabled")] }).length).toBe(0);
    // User's own row re-enables over the workspace default.
    expect(
      resolveRecipients({ event: baseEvent(), members: humans, subscriptions: [sub], prefs: [pref("*", "ws1", "", "disabled"), pref("u1", "ws1", "", "enabled")] }).length,
    ).toBe(1);
    // Event-type row beats category row.
    expect(
      resolveRecipients({ event: baseEvent(), members: humans, subscriptions: [sub], prefs: [pref("u1", "ws1", "", "enabled"), pref("u1", "ws1", "run.failed", "disabled")] }).length,
    ).toBe(0);
  });

  it("success is opt-in; a recovery follows failure rules", () => {
    const success = baseEvent({ eventType: "run.succeeded", severity: "success" });
    expect(resolveRecipients({ event: success, members: humans, subscriptions: [sub], prefs: [] }).length).toBe(0);
    const recoveredOut = resolveRecipients({ event: success, members: humans, subscriptions: [sub], prefs: [], recovered: true });
    expect(recoveredOut.length).toBe(1);
    expect(recoveredOut[0]!.titleKey).toBe("notifications.run.recovered.title");
  });

  it("two users in one workspace receive different optional notifications", async () => {
    await subscribe("u1", "project", "p1");
    await subscribe("u2", "project", "p1");
    await store.replaceNotificationPreferences("u2", undefined, [
      { userId: "u2", workspaceId: "", category: "run", eventType: "", inAppMode: "disabled", emailMode: "default", updatedAt: 0 },
    ]);
    await emitNotificationEvent(store, {
      type: "run.failed",
      workspaceId: "ws1",
      projectId: "p1",
      sourceType: "run",
      sourceId: "r9",
      occurredAt: 200,
      dedupeKey: "run.failed:r9",
      payload: { runId: "r9", pipeline: "ci", projectId: "p1", workspaceId: "ws1", triggeredBy: null },
    });
    await dispatchNotificationEvents(deps());
    expect((await store.listNotifications("u1")).length).toBe(1);
    expect((await store.listNotifications("u2")).length).toBe(0);
    // ...but a mandatory security event still reaches u2.
    await emitNotificationEvent(store, {
      type: "security.token_created",
      sourceType: "user",
      sourceId: "u2",
      occurredAt: 201,
      dedupeKey: "security.token_created:u2:201",
      payload: { userId: "u2", userName: "bob" },
    });
    await dispatchNotificationEvents(deps());
    expect((await store.listNotifications("u2")).length).toBe(1);
  });
});

describe("withNotificationOutbox", () => {
  it("finishRun writes a run.failed outbox event once", async () => {
    const wrapped = withNotificationOutbox(store);
    await wrapped.startRun({ id: "r5", pipeline: "ci", startedAt: 1, projectId: "p1", triggeredBy: "alice" });
    await wrapped.finishRun("r5", { status: "failed", exitCode: 1, finishedAt: 2, durationMs: 1 });
    await wrapped.finishRun("r5", { status: "failed", exitCode: 1, finishedAt: 2, durationMs: 1 });
    const events = await store.listUnprocessedNotificationEvents(10);
    expect(events.length).toBe(1);
    expect(events[0]!.eventType).toBe("run.failed");
    expect(events[0]!.payload.runId).toBe("r5");
  });

  it("cancelled runs emit nothing", async () => {
    const wrapped = withNotificationOutbox(store);
    await wrapped.startRun({ id: "r6", pipeline: "ci", startedAt: 1, projectId: "p1", triggeredBy: "alice" });
    await wrapped.finishRun("r6", { status: "cancelled", exitCode: 130, finishedAt: 2, durationMs: 1 });
    expect((await store.listUnprocessedNotificationEvents(10)).length).toBe(0);
  });
});

describe("service authorization", () => {
  let seq = 0;
  const ctx = () => ({ store, logsRoot: join(dir, "runs"), env: {}, now: () => 1000, genId: () => `id${++seq}`, actor: "tester" });
  const alice = { id: "u1", name: "alice", role: "member" as const };

  it("non-admin members cannot write workspace notification defaults", async () => {
    const { putWorkspaceNotificationDefaults, getWorkspaceNotificationDefaults } = await import("../src/notifications.js");
    const res = await putWorkspaceNotificationDefaults(ctx(), alice, "ws1", { items: [] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("forbidden");
    const read = await getWorkspaceNotificationDefaults(ctx(), alice, "ws1");
    expect(read.ok).toBe(false);
  });

  it("workspace admins can write defaults; users can save their own preferences", async () => {
    const { putWorkspaceNotificationDefaults, putMyNotificationPreferences } = await import("../src/notifications.js");
    await member("ws1", "u1", "workspace_admin");
    const res = await putWorkspaceNotificationDefaults(ctx(), alice, "ws1", {
      items: [{ workspaceId: "ws1", category: "run", eventType: "", inAppMode: "disabled" }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.items[0]).toMatchObject({ category: "run", inAppMode: "disabled" });
    const mine = await putMyNotificationPreferences(ctx(), alice, {
      items: [{ category: "membership", inAppMode: "enabled" }],
    });
    expect(mine.ok).toBe(true);
    expect((await store.listNotificationPreferences("u1")).length).toBe(1);
    expect((await store.listNotificationPreferences("*", "ws1")).length).toBe(1);
  });
});
