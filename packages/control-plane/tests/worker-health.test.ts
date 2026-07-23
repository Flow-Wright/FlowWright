import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { WORKER_PROTOCOL_VERSION } from "@flowwright/api-contract";
import { sweepWorkerHealth } from "../src/worker-health.js";
import { dispatchNotificationEvents } from "../src/notifications.js";

let dir: string;
let store: RunStore;

async function addUser(id: string, name: string, role = "member"): Promise<void> {
  await store.addUser({ id, name, tokenHash: `th-${id}`, role, createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
}

async function registerWorker(id: string, lastSeen: number): Promise<void> {
  await store.registerWorker({ id, host: `${id}.local`, pid: 1, concurrency: 1, labels: [], capabilities: [], version: "1.0.0", protocol: WORKER_PROTOCOL_VERSION, startedAt: 0, lastSeen });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-wh-"));
  store = await openRunStore(join(dir, "state.db"));
  await addUser("admin1", "root", "admin");
  await addUser("member1", "alice", "member");
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

const STALE_NOW = 100_000; // > WORKER_STALE_MS past lastSeen 0

describe("heartbeat-loss alerting", () => {
  it("emits exactly one alert per outage across repeated sweeps", async () => {
    await registerWorker("w1", 0);
    expect(await sweepWorkerHealth({ store, now: () => STALE_NOW })).toBe(1);
    expect(await sweepWorkerHealth({ store, now: () => STALE_NOW })).toBe(0); // dedupe on lastSeen
    expect(await sweepWorkerHealth({ store, now: () => STALE_NOW + 5_000 })).toBe(0);
  });

  it("emits nothing for a worker whose heartbeat is fresh", async () => {
    await registerWorker("w1", STALE_NOW - 1_000); // within WORKER_STALE_MS
    expect(await sweepWorkerHealth({ store, now: () => STALE_NOW })).toBe(0);
  });

  it("alerts again after the worker recovers and dies a second time", async () => {
    await registerWorker("w1", 0);
    expect(await sweepWorkerHealth({ store, now: () => STALE_NOW })).toBe(1);
    // Recovery: a fresh heartbeat moves lastSeen forward.
    await store.heartbeatWorker("w1", { active: 0, lastSeen: STALE_NOW });
    expect(await sweepWorkerHealth({ store, now: () => STALE_NOW + 1_000 })).toBe(0); // fresh again
    // Second outage: new lastSeen ⇒ new dedupe key ⇒ new alert.
    expect(await sweepWorkerHealth({ store, now: () => STALE_NOW * 2 })).toBe(1);
  });

  it("fans a heartbeat-loss event out to instance admins only", async () => {
    await registerWorker("w1", 0);
    await sweepWorkerHealth({ store, now: () => STALE_NOW });
    await dispatchNotificationEvents({ store, now: () => STALE_NOW });
    expect((await store.listNotifications("admin1")).length).toBe(1);
    expect((await store.listNotifications("member1")).length).toBe(0);
  });

  it("respects an admin's opt-out preference", async () => {
    await store.replaceNotificationPreferences("admin1", "", [{ userId: "admin1", workspaceId: "", category: "operational", eventType: "", inAppMode: "disabled", emailMode: "off", updatedAt: 0 }]);
    await registerWorker("w1", 0);
    await sweepWorkerHealth({ store, now: () => STALE_NOW });
    await dispatchNotificationEvents({ store, now: () => STALE_NOW });
    expect((await store.listNotifications("admin1")).length).toBe(0);
  });
});
