import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, META_POOL_QUOTAS, META_SPECIALIZED, type RunStore } from "@flowwright/runtime";
import { applySchedulingConfig } from "../src/scheduling.js";

let dir: string;
let store: RunStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-sched-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("applySchedulingConfig", () => {
  it("stamps the specialized set and pool quotas into meta", async () => {
    applySchedulingConfig(store, { specializedCapabilities: ["gpu"], specializedLabels: ["prod"], poolQuotas: { gpu: 2 } });
    expect(JSON.parse((await store.getMeta(META_SPECIALIZED))!)).toEqual({ labels: ["prod"], capabilities: ["gpu"] });
    expect(JSON.parse((await store.getMeta(META_POOL_QUOTAS))!)).toEqual({ gpu: 2 });
  });

  it("clears the keys when the section is empty/absent (feature off, authoritative)", async () => {
    applySchedulingConfig(store, { specializedCapabilities: ["gpu"], poolQuotas: { gpu: 2 } });
    // A later reload that no longer declares scheduling reverts the keys.
    applySchedulingConfig(store, undefined);
    expect(await store.getMeta(META_SPECIALIZED)).toBeNull();
    expect(await store.getMeta(META_POOL_QUOTAS)).toBeNull();
  });

  it("is read end-to-end by the claim loop (pool quota defers an over-cap run)", async () => {
    applySchedulingConfig(store, { poolQuotas: { gpu: 1 } });
    await store.enqueueRun({ id: "g1", pipeline: "p", projectId: "proj", queuedAt: 1, routing: { requiredLabels: ["gpu"] } });
    await store.enqueueRun({ id: "g2", pipeline: "p", projectId: "proj", queuedAt: 2, routing: { requiredLabels: ["gpu"] } });
    const c = async (id: string): Promise<string | null> => (await store.claimNextRun({ workerId: id, labels: ["gpu"], capabilities: [], leaseMs: 1000, now: Date.now() }))?.id ?? null;
    expect(await c("w1")).toBe("g1");
    expect(await c("w2")).toBeNull(); // g2 deferred — gpu pool at quota 1
  });
});
