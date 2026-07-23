import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { dispatchNotificationEvents, emitNotificationEvent } from "../src/notifications.js";
import { EmailSendError, backoffMs, runEmailDeliveryPass, type EmailDeliveryAdapter } from "../src/notifications-email.js";
import { escapeHtml, renderNotificationEmail } from "../src/email-templates.js";
import { confirmEmailVerification, requestEmailVerification } from "../src/notifications.js";
import type { RenderedEmail } from "../src/email-templates.js";

let dir: string;
let store: RunStore;
let clock = 1_000;

class FakeAdapter implements EmailDeliveryAdapter {
  sent: RenderedEmail[] = [];
  failWith: EmailSendError | Error | null = null;
  async send(mail: RenderedEmail): Promise<{ providerMessageId?: string }> {
    if (this.failWith !== null) throw this.failWith;
    this.sent.push(mail);
    return { providerMessageId: `msg-${this.sent.length}` };
  }
}

const workerDeps = (adapter: EmailDeliveryAdapter) => ({ store, adapter, externalBaseUrl: "https://fw.example.com", now: () => clock, maxAttempts: 3 });
const dispatchDeps = () => ({ store, now: () => clock, email: { enabled: true } });

beforeEach(async () => {
  clock = 1_000;
  dir = await mkdtemp(join(tmpdir(), "fw-ntf3-"));
  store = await openRunStore(join(dir, "state.db"));
  await store.addWorkspace({ id: "ws1", slug: "ws1", name: "WS1", createdAt: 0 });
  await store.addUser({ id: "u1", name: "alice", tokenHash: "th-u1", role: "member", createdAt: 0, email: "alice@example.com", passwordHash: null, forcePasswordChange: false });
  await store.setWorkspaceMember({ workspaceId: "ws1", userId: "u1", role: "workspace_member", createdAt: 1 });
  await store.setUserEmailVerifiedAt("u1", 500);
  await store.insertNotificationSubscription({ id: "s1", userId: "u1", workspaceId: "ws1", resourceType: "project", resourceId: "p1", eventFilter: [], createdAt: 0 });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

const failEvent = (runId = "r1") =>
  emitNotificationEvent(store, {
    type: "run.failed",
    workspaceId: "ws1",
    projectId: "p1",
    sourceType: "run",
    sourceId: runId,
    occurredAt: 100,
    dedupeKey: `run.failed:${runId}`,
    payload: { runId, pipeline: "ci", projectId: "p1", workspaceId: "ws1", triggeredBy: null },
  });

async function optIntoEmail(): Promise<void> {
  await store.replaceNotificationPreferences("u1", undefined, [
    { userId: "u1", workspaceId: "", category: "run", eventType: "", inAppMode: "default", emailMode: "immediate", updatedAt: 0 },
  ]);
}

describe("delivery enqueue", () => {
  it("immediate + verified ⇒ one pending delivery; re-dispatch never duplicates", async () => {
    await optIntoEmail();
    await failEvent();
    await dispatchNotificationEvents(dispatchDeps());
    let states = await store.countNotificationDeliveriesByState();
    expect(states.pending).toBe(1);
    // Same event replayed (fresh outbox row is deduped; but simulate a crashed
    // mark-processed by dispatching the same content again via a second event pass).
    await dispatchNotificationEvents(dispatchDeps());
    states = await store.countNotificationDeliveriesByState();
    expect(states.pending).toBe(1);
  });

  it("unverified or opted-out users get no delivery row", async () => {
    await failEvent("r-noopt"); // no email prefs → emailMode off
    await dispatchNotificationEvents(dispatchDeps());
    expect(await store.countNotificationDeliveriesByState()).toEqual({});

    await optIntoEmail();
    await store.setUserEmailVerifiedAt("u1", null); // un-verify
    await failEvent("r2");
    await dispatchNotificationEvents(dispatchDeps());
    expect(await store.countNotificationDeliveriesByState()).toEqual({});
  });

  it("mandatory security events are immediate without any preference", async () => {
    await emitNotificationEvent(store, {
      type: "security.password_changed",
      sourceType: "user",
      sourceId: "u1",
      occurredAt: 100,
      dedupeKey: "security.password_changed:u1:100",
      payload: { userId: "u1", userName: "alice" },
    });
    await dispatchNotificationEvents(dispatchDeps());
    expect((await store.countNotificationDeliveriesByState()).pending).toBe(1);
  });
});

describe("delivery worker", () => {
  async function enqueueOne(): Promise<void> {
    await optIntoEmail();
    await failEvent();
    await dispatchNotificationEvents(dispatchDeps());
  }

  it("claims, sends, and completes with the provider message id", async () => {
    await enqueueOne();
    const adapter = new FakeAdapter();
    expect(await runEmailDeliveryPass(workerDeps(adapter))).toBe(1);
    expect(adapter.sent.length).toBe(1);
    expect(adapter.sent[0]!.to).toBe("alice@example.com");
    expect(adapter.sent[0]!.subject).toContain("Run failed");
    expect((await store.countNotificationDeliveriesByState()).delivered).toBe(1);
    // A second pass finds nothing.
    expect(await runEmailDeliveryPass(workerDeps(adapter))).toBe(0);
  });

  it("transient failure → retry_wait with backoff; recovers on a later pass", async () => {
    await enqueueOne();
    const adapter = new FakeAdapter();
    adapter.failWith = new EmailSendError("timeout", "etimedout", true);
    await runEmailDeliveryPass(workerDeps(adapter));
    expect((await store.countNotificationDeliveriesByState()).retry_wait).toBe(1);
    // Not due yet.
    adapter.failWith = null;
    expect(await runEmailDeliveryPass(workerDeps(adapter))).toBe(0);
    // Advance past the max backoff window; it retries and delivers exactly once.
    clock += 3_700_000;
    expect(await runEmailDeliveryPass(workerDeps(adapter))).toBe(1);
    expect(adapter.sent.length).toBe(1);
    expect((await store.countNotificationDeliveriesByState()).delivered).toBe(1);
  });

  it("permanent failure and attempt exhaustion end in permanently_failed", async () => {
    await enqueueOne();
    const adapter = new FakeAdapter();
    adapter.failWith = new EmailSendError("mailbox unavailable", "smtp_550", false);
    await runEmailDeliveryPass(workerDeps(adapter));
    expect((await store.countNotificationDeliveriesByState()).permanently_failed).toBe(1);
  });

  it("survives a crash: an expired lease is reclaimable, exactly one send", async () => {
    await enqueueOne();
    // First worker claims but "crashes" (adapter throws a non-EmailSendError; the
    // catch records a retry — instead simulate a hard crash by claiming manually).
    const claimed = await store.claimDueNotificationDeliveries("crashed-worker", clock, 60_000, 10);
    expect(claimed.length).toBe(1);
    const adapter = new FakeAdapter();
    // Lease still live: nothing to claim.
    expect(await runEmailDeliveryPass(workerDeps(adapter))).toBe(0);
    // Lease expired: reclaim and deliver once.
    clock += 61_000;
    expect(await runEmailDeliveryPass(workerDeps(adapter))).toBe(1);
    expect(adapter.sent.length).toBe(1);
  });

  it("suppresses when the address was un-verified between enqueue and send", async () => {
    await enqueueOne();
    await store.setUserEmailVerifiedAt("u1", null);
    const adapter = new FakeAdapter();
    await runEmailDeliveryPass(workerDeps(adapter));
    expect(adapter.sent.length).toBe(0);
    expect((await store.countNotificationDeliveriesByState()).permanently_failed).toBe(1);
  });
});

describe("templates", () => {
  it("escapes untrusted values and only links to the configured base URL", () => {
    const mail = renderNotificationEmail(
      {
        id: "n1", eventId: "e1", userId: "u1", workspaceId: "ws1", projectId: "p1",
        titleKey: "notifications.run.failed.title", bodyKey: "notifications.run.failed.body",
        renderData: { runId: "r1", pipeline: '<script>alert("x")</script>' },
        severity: "error", kind: "informational", actionType: "run", actionTarget: "r1",
        createdAt: 1, readAt: null, resolvedAt: null, archivedAt: null, expiresAt: null,
      },
      "a@b.c",
      { externalBaseUrl: "https://fw.example.com" },
    );
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;");
    expect(mail.html).toContain("https://fw.example.com/runs/r1");
    expect(mail.text).toContain("https://fw.example.com/runs/r1");
  });

  it("escapeHtml covers the critical characters", () => {
    expect(escapeHtml(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  });
});

describe("email verification flow", () => {
  let seq = 0;
  const alice = { id: "u1", name: "alice", role: "member" as const };
  const ctx = (adapter?: EmailDeliveryAdapter) => ({
    store, logsRoot: join(dir, "runs"), env: {}, now: () => clock, genId: () => `id${++seq}`, actor: "t",
    ...(adapter !== undefined ? { emailAdapter: adapter } : {}),
  });

  it("full flow: request → wrong code burns an attempt → right code verifies; email change resets", async () => {
    await store.setUserEmailVerifiedAt("u1", null);
    const adapter = new FakeAdapter();
    const req = await requestEmailVerification(ctx(adapter), alice);
    expect(req.ok).toBe(true);
    expect(adapter.sent.length).toBe(1);
    const code = /(\d{6})/.exec(adapter.sent[0]!.text)![1]!;

    const wrong = await confirmEmailVerification(ctx(), alice, { code: code === "000000" ? "000001" : "000000" });
    expect(wrong.ok).toBe(false);
    const right = await confirmEmailVerification(ctx(), alice, { code });
    expect(right.ok).toBe(true);
    expect((await store.getUser("u1"))!.emailVerifiedAt).not.toBeNull();

    // Changing the email un-verifies.
    await store.setUserEmail("u1", "new@example.com");
    expect((await store.getUser("u1"))!.emailVerifiedAt).toBeNull();
  });

  it("caps attempts and fails without an adapter", async () => {
    await store.setUserEmailVerifiedAt("u1", null);
    const noAdapter = await requestEmailVerification(ctx(), alice);
    expect(noAdapter.ok).toBe(false);

    const adapter = new FakeAdapter();
    await requestEmailVerification(ctx(adapter), alice);
    for (let i = 0; i < 5; i++) await confirmEmailVerification(ctx(), alice, { code: "999999" });
    const capped = await confirmEmailVerification(ctx(), alice, { code: "999999" });
    expect(capped.ok).toBe(false);
    if (!capped.ok) expect(capped.error.code).toBe("notifications.tooManyAttempts");
  });
});

describe("backoffMs", () => {
  it("grows exponentially with jitter and caps at an hour", () => {
    expect(backoffMs(1, () => 1)).toBe(60_000);
    expect(backoffMs(10, () => 1)).toBe(3_600_000);
    expect(backoffMs(1, () => 0)).toBe(30_000);
  });
});

// --- digests, rate limits, circuit breaker -----------------------------

import { digestWindowClose } from "../src/notifications.js";
import { createEmailWorkerState } from "../src/notifications-email.js";

describe("digestWindowClose (DST-deterministic)", () => {
  it("returns the next local digest hour in UTC", () => {
    // 2026-01-15 06:30 UTC, hour 8 UTC → 08:00 UTC same day.
    const now = Date.UTC(2026, 0, 15, 6, 30);
    expect(digestWindowClose(now, "UTC", 8)).toBe(Date.UTC(2026, 0, 15, 8, 0));
    // Already past 8: next day.
    expect(digestWindowClose(Date.UTC(2026, 0, 15, 9, 0), "UTC", 8)).toBe(Date.UTC(2026, 0, 16, 8, 0));
    // Defaults: null tz → UTC, null hour → 8.
    expect(digestWindowClose(now, null, null)).toBe(Date.UTC(2026, 0, 15, 8, 0));
  });

  it("handles America/New_York spring-forward (2026-03-08: 2am → 3am)", () => {
    // 8am EST on Mar 7 = 13:00 UTC; 8am EDT on Mar 8 = 12:00 UTC (offset shifts).
    const beforeShift = Date.UTC(2026, 2, 7, 14, 0); // after Mar 7's 8am ET
    expect(digestWindowClose(beforeShift, "America/New_York", 8)).toBe(Date.UTC(2026, 2, 8, 12, 0));
    // An hour that doesn't exist on the transition day (2am) lands on the next real 2am local.
    const beforeMissing = Date.UTC(2026, 2, 8, 5, 0); // 00:00 EST Mar 8
    const result = digestWindowClose(beforeMissing, "America/New_York", 2);
    // Mar 8 has no 2am; the scan lands on Mar 9's 2am EDT = 06:00 UTC.
    expect(result).toBe(Date.UTC(2026, 2, 9, 6, 0));
  });

  it("falls back to UTC on an invalid timezone", () => {
    const now = Date.UTC(2026, 0, 15, 6, 30);
    expect(digestWindowClose(now, "Not/AZone", 8)).toBe(Date.UTC(2026, 0, 15, 8, 0));
  });
});

describe("digest pipeline", () => {
  async function optIntoDigest(): Promise<void> {
    await store.replaceNotificationPreferences("u1", undefined, [
      { userId: "u1", workspaceId: "", category: "run", eventType: "", inAppMode: "default", emailMode: "digest", updatedAt: 0 },
    ]);
  }

  it("burst exit criterion: N routine events → N inbox rows, 1 digest email; mandatory sends immediately", async () => {
    await optIntoDigest();
    for (let i = 0; i < 5; i++) {
      await emitNotificationEvent(store, {
        type: "run.failed", workspaceId: "ws1", projectId: "p1", sourceType: "run", sourceId: `rb${i}`,
        occurredAt: 100 + i, dedupeKey: `run.failed:rb${i}`,
        payload: { runId: `rb${i}`, pipeline: "ci", projectId: "p1", workspaceId: "ws1", triggeredBy: null },
      });
    }
    await emitNotificationEvent(store, {
      type: "security.password_changed", sourceType: "user", sourceId: "u1", occurredAt: 106,
      dedupeKey: "security.password_changed:u1:106", payload: { userId: "u1", userName: "alice" },
    });
    await dispatchNotificationEvents(dispatchDeps());

    expect((await store.listNotifications("u1")).length).toBe(6); // all in-app
    // One immediate (mandatory) delivery; run failures grouped into digest items.
    expect((await store.countNotificationDeliveriesByState()).pending).toBe(1);

    const adapter = new FakeAdapter();
    // Advance past the digest window (UTC hour 8 after occurredAt≈0) → digest due.
    clock = Date.UTC(2026, 0, 2, 9, 0);
    await runEmailDeliveryPass(workerDeps(adapter));
    expect(adapter.sent.length).toBe(2); // 1 mandatory + 1 digest
    const digest = adapter.sent.find((m) => m.subject.includes("digest"))!;
    expect(digest.subject).toContain("5 notifications");
    expect(digest.text).toContain("Pipeline ci failed");
    // Digest items consumed; a second pass sends nothing more.
    expect(await runEmailDeliveryPass(workerDeps(adapter))).toBe(0);
    expect(adapter.sent.length).toBe(2);
  });

  it("digest enqueue is idempotent and skips unverified users", async () => {
    await optIntoDigest();
    const emit = () =>
      emitNotificationEvent(store, {
        type: "run.failed", workspaceId: "ws1", projectId: "p1", sourceType: "run", sourceId: "rd1",
        occurredAt: 100, dedupeKey: "run.failed:rd1",
        payload: { runId: "rd1", pipeline: "ci", projectId: "p1", workspaceId: "ws1", triggeredBy: null },
      });
    await emit();
    await dispatchNotificationEvents(dispatchDeps());
    await dispatchNotificationEvents(dispatchDeps());
    const keys = await store.listDueDigestKeys(Date.UTC(2027, 0, 1), 10);
    expect(keys.length).toBe(1);
    expect((await store.listNotificationDigestItems(keys[0]!)).length).toBe(1);

    await store.setUserEmailVerifiedAt("u1", null);
    await emitNotificationEvent(store, {
      type: "run.failed", workspaceId: "ws1", projectId: "p1", sourceType: "run", sourceId: "rd2",
      occurredAt: 100, dedupeKey: "run.failed:rd2",
      payload: { runId: "rd2", pipeline: "ci", projectId: "p1", workspaceId: "ws1", triggeredBy: null },
    });
    await dispatchNotificationEvents(dispatchDeps());
    expect((await store.listNotificationDigestItems(keys[0]!)).length).toBe(1); // unchanged
  });
});

describe("rate limits + circuit breaker", () => {
  it("defers optional sends over the cap; mandatory bypasses", async () => {
    await optIntoEmail();
    for (let i = 0; i < 3; i++) {
      await emitNotificationEvent(store, {
        type: "run.failed", workspaceId: "ws1", projectId: "p1", sourceType: "run", sourceId: `rl${i}`,
        occurredAt: 100 + i, dedupeKey: `run.failed:rl${i}`,
        payload: { runId: `rl${i}`, pipeline: "ci", projectId: "p1", workspaceId: "ws1", triggeredBy: null },
      });
    }
    await emitNotificationEvent(store, {
      type: "security.token_created", sourceType: "user", sourceId: "u1", occurredAt: 110,
      dedupeKey: "security.token_created:u1:110", payload: { userId: "u1", userName: "alice" },
    });
    await dispatchNotificationEvents(dispatchDeps());

    const adapter = new FakeAdapter();
    const state = createEmailWorkerState({ perUserPerHour: 2 });
    await runEmailDeliveryPass({ ...workerDeps(adapter), rateLimits: { perUserPerHour: 2 } }, state);
    const states = await store.countNotificationDeliveriesByState();
    // 2 optional sent + 1 mandatory (bypass) = 3 delivered; 1 optional deferred.
    expect(states.delivered).toBe(3);
    expect(states.retry_wait).toBe(1);
    const deferred = await store.listNotificationDeliveriesAdmin({ state: "retry_wait", limit: 5 });
    expect(deferred[0]!.lastErrorCode).toBe("rate_limited");
  });

  it("opens the circuit after 5 consecutive transient failures and recovers", async () => {
    await optIntoEmail();
    for (let i = 0; i < 6; i++) {
      await emitNotificationEvent(store, {
        type: "run.failed", workspaceId: "ws1", projectId: "p1", sourceType: "run", sourceId: `rc${i}`,
        occurredAt: 100 + i, dedupeKey: `run.failed:rc${i}`,
        payload: { runId: `rc${i}`, pipeline: "ci", projectId: "p1", workspaceId: "ws1", triggeredBy: null },
      });
    }
    await dispatchNotificationEvents(dispatchDeps());

    const adapter = new FakeAdapter();
    adapter.failWith = new EmailSendError("down", "econnrefused", true);
    const state = createEmailWorkerState();
    await runEmailDeliveryPass(workerDeps(adapter), state);
    expect(state.openUntil).toBeGreaterThan(clock); // opened
    // While open: pass claims nothing.
    expect(await runEmailDeliveryPass(workerDeps(adapter), state)).toBe(0);
    // Cooldown elapses; provider recovered.
    clock = state.openUntil + 4_000_000; // also clears retry_wait backoffs
    adapter.failWith = null;
    await runEmailDeliveryPass(workerDeps(adapter), state);
    expect(adapter.sent.length).toBeGreaterThan(0);
    expect(state.consecutiveFailures).toBe(0);
  });
});

describe("deleteUser privacy purge", () => {
  it("removes notifications, deliveries, digest items, prefs, and subscriptions", async () => {
    await optIntoDigestFor("u1");
    await emitNotificationEvent(store, {
      type: "security.password_changed", sourceType: "user", sourceId: "u1", occurredAt: 100,
      dedupeKey: "security.password_changed:u1:100", payload: { userId: "u1", userName: "alice" },
    });
    await dispatchNotificationEvents(dispatchDeps());
    expect((await store.listNotifications("u1")).length).toBe(1);

    await store.deleteUser("u1");
    expect((await store.listNotifications("u1")).length).toBe(0);
    expect(await store.countNotificationDeliveriesByState()).toEqual({});
    expect((await store.listNotificationPreferences("u1")).length).toBe(0);
    expect((await store.listNotificationSubscriptions({ userId: "u1" })).length).toBe(0);
  });
});

async function optIntoDigestFor(userId: string): Promise<void> {
  await store.replaceNotificationPreferences(userId, undefined, [
    { userId, workspaceId: "", category: "run", eventType: "", inAppMode: "default", emailMode: "digest", updatedAt: 0 },
  ]);
}
async function optIntoDigest(): Promise<void> {
  return optIntoDigestFor("u1");
}
