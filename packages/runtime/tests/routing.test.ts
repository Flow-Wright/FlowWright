import { describe, it, expect } from "vitest";
import { openRunStore, type RunStore } from "../src/index.js";

async function store(): Promise<RunStore> {
  return openRunStore(":memory:");
}

const claim = async (s: RunStore, workerId: string, labels: string[], capabilities: string[] = []): Promise<string | null> =>
  (await s.claimNextRun({ workerId, labels, capabilities, leaseMs: 1000, now: Date.now() }))?.id ?? null;

const enqueue = (s: RunStore, id: string, requiredLabels: string[], queuedAt: number): Promise<void> =>
  s.enqueueRun({ id, pipeline: "p", projectId: "proj", queuedAt, ...(requiredLabels.length > 0 ? { routing: { requiredLabels } } : {}) });

const enqueueCaps = (s: RunStore, id: string, requiredCapabilities: string[], queuedAt: number): Promise<void> =>
  s.enqueueRun({ id, pipeline: "p", projectId: "proj", queuedAt, routing: { requiredCapabilities } });

describe("label-aware run claiming", () => {
  it("a gpu run is claimed only by a gpu worker", async () => {
    const s = await store();
    await enqueue(s, "r-gpu", ["gpu"], 1);
    expect(await claim(s, "w-cpu", [])).toBeNull(); // non-gpu worker skips it
    expect(await claim(s, "w-gpu", ["gpu"])).toBe("r-gpu"); // gpu worker claims it
    await s.close();
  });

  it("does not head-of-line block: a later compatible run is claimed past an incompatible older one", async () => {
    const s = await store();
    await enqueue(s, "r-gpu", ["gpu"], 1); // oldest, incompatible with a cpu worker
    await enqueue(s, "r-plain", [], 2); // later, no requirements
    expect(await claim(s, "w-cpu", [])).toBe("r-plain"); // skips r-gpu, claims r-plain
    expect(await claim(s, "w-gpu", ["gpu"])).toBe("r-gpu"); // r-gpu still claimable
    await s.close();
  });

  it("preserves FIFO within the compatible subset", async () => {
    const s = await store();
    await enqueue(s, "r1", ["gpu"], 1);
    await enqueue(s, "r2", [], 2);
    await enqueue(s, "r3", ["gpu"], 3);
    expect(await claim(s, "w-gpu", ["gpu"])).toBe("r1"); // oldest compatible
    expect(await claim(s, "w-gpu", ["gpu"])).toBe("r2"); // next (no-req is compatible too)
    expect(await claim(s, "w-gpu", ["gpu"])).toBe("r3");
    await s.close();
  });

  it("requires every label (subset/AND semantics)", async () => {
    const s = await store();
    await enqueue(s, "r", ["gpu", "linux"], 1);
    expect(await claim(s, "w-partial", ["gpu"])).toBeNull(); // missing linux
    expect(await claim(s, "w-super", ["gpu", "linux", "x64"])).toBe("r"); // superset is fine
    await s.close();
  });

  it("a no-requirement run is claimable by any worker (back-compat)", async () => {
    const s = await store();
    await enqueue(s, "r", [], 1);
    expect(await claim(s, "w-anything", [])).toBe("r");
    await s.close();
  });

  it("round-trips requiredLabels onto the run row", async () => {
    const s = await store();
    await enqueue(s, "r", ["gpu", "linux"], 1);
    expect((await s.getRun("r"))?.requiredLabels).toEqual(["gpu", "linux"]);
    await s.close();
  });

  it("also gates on required capabilities", async () => {
    const s = await store();
    await enqueueCaps(s, "r-docker", ["docker"], 1);
    expect(await claim(s, "w-plain", [], [])).toBeNull(); // worker has no docker capability
    expect(await claim(s, "w-docker", [], ["docker"])).toBe("r-docker");
    expect((await s.getRun("r-docker"))?.requiredCapabilities).toEqual(["docker"]);
    await s.close();
  });

  it("listQueuedRunsWithRouting returns queued runs with their routing", async () => {
    const s = await store();
    await enqueue(s, "r1", ["gpu"], 1);
    await enqueueCaps(s, "r2", ["docker"], 2);
    const queued = await s.listQueuedRunsWithRouting();
    expect(queued.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(queued[1]!.requiredCapabilities).toEqual(["docker"]);
    await s.close();
  });
});

/** Add a project with scheduling attributes; other fields use defaults. */
function addProject(s: RunStore, id: string, over: { priority?: number; maxConcurrency?: number | null; preferredLabels?: string[] } = {}): Promise<void> {
  return s.addProject({
    id, workspaceId: "ws-default", slug: id, name: id, repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0,
    requiredLabels: [], requiredCapabilities: [], priority: over.priority ?? 0, maxConcurrency: over.maxConcurrency ?? null, preferredLabels: over.preferredLabels ?? [],
  });
}

describe("advanced scheduling", () => {
  it("claims higher-priority runs first, FIFO within a tier", async () => {
    const s = await store();
    await s.enqueueRun({ id: "low1", pipeline: "p", projectId: "proj", queuedAt: 1, priority: 0 });
    await s.enqueueRun({ id: "hi1", pipeline: "p", projectId: "proj", queuedAt: 2, priority: 10 });
    await s.enqueueRun({ id: "hi2", pipeline: "p", projectId: "proj", queuedAt: 3, priority: 10 });
    // Highest priority first; within priority 10, the older (hi1) before hi2; then low1.
    expect(await claim(s, "w", [])).toBe("hi1");
    expect(await claim(s, "w", [])).toBe("hi2");
    expect(await claim(s, "w", [])).toBe("low1");
    await s.close();
  });

  it("enforces a per-project concurrency cap without head-of-line blocking", async () => {
    const s = await store();
    await addProject(s, "capped", { maxConcurrency: 1 });
    await addProject(s, "other");
    await s.enqueueRun({ id: "c1", pipeline: "p", projectId: "capped", queuedAt: 1 });
    await s.enqueueRun({ id: "c2", pipeline: "p", projectId: "capped", queuedAt: 2 });
    await s.enqueueRun({ id: "o1", pipeline: "p", projectId: "other", queuedAt: 3 });

    expect(await claim(s, "w1", [])).toBe("c1"); // capped now has 1 running (its cap)
    // c2 is deferred (capped at limit); the younger other-project run still claims.
    expect(await claim(s, "w2", [])).toBe("o1");
    expect(await claim(s, "w3", [])).toBeNull(); // only c2 left, still capped

    // Freeing c1 lets c2 through.
    await s.finishRun("c1", { status: "success", exitCode: 0, finishedAt: 10, durationMs: 1 });
    expect(await claim(s, "w4", [])).toBe("c2");
    await s.close();
  });

  it("uncapped projects (null max_concurrency) run unbounded", async () => {
    const s = await store();
    await addProject(s, "proj"); // maxConcurrency null
    await s.enqueueRun({ id: "a", pipeline: "p", projectId: "proj", queuedAt: 1 });
    await s.enqueueRun({ id: "b", pipeline: "p", projectId: "proj", queuedAt: 2 });
    expect(await claim(s, "w1", [])).toBe("a");
    expect(await claim(s, "w2", [])).toBe("b"); // both run despite same project
    await s.close();
  });

  it("soft affinity: a worker prefers a run whose preferredLabels it has, over an older non-affine one", async () => {
    const s = await store();
    await s.enqueueRun({ id: "plain", pipeline: "p", projectId: "proj", queuedAt: 1 }); // older, no preference
    await s.enqueueRun({ id: "gpuPref", pipeline: "p", projectId: "proj", queuedAt: 2, routing: { preferredLabels: ["gpu"] } });
    // A gpu worker is affine to gpuPref → takes it despite plain being older (same priority).
    expect(await claim(s, "gpuW", ["gpu"])).toBe("gpuPref");
    // A non-gpu worker isn't affine → plain FIFO.
    expect(await claim(s, "cpuW", [])).toBe("plain");
    await s.close();
  });

  it("affinity never overrides priority (preference is a within-tier tie-breaker)", async () => {
    const s = await store();
    await s.enqueueRun({ id: "hiPlain", pipeline: "p", projectId: "proj", queuedAt: 1, priority: 5 });
    await s.enqueueRun({ id: "loPref", pipeline: "p", projectId: "proj", queuedAt: 2, priority: 0, routing: { preferredLabels: ["gpu"] } });
    // Even though the gpu worker is affine to loPref, the higher-priority run wins.
    expect(await claim(s, "gpuW", ["gpu"])).toBe("hiPlain");
    await s.close();
  });
});

/** Register a live (fresh-heartbeat), idle worker for fleet-aware tests. */
function addWorker(s: RunStore, id: string, capabilities: string[], concurrency = 1): Promise<void> {
  return s.registerWorker({ id, host: "h", pid: 1, concurrency, labels: [], capabilities, version: "v", protocol: 1, startedAt: Date.now(), lastSeen: Date.now() });
}

describe("fleet-aware scheduling", () => {
  it("enforces a per-label pool quota on concurrent runs (head-of-line-free)", async () => {
    const s = await store();
    await s.setMeta("scheduling_pool_quotas", JSON.stringify({ gpu: 1 }));
    await s.enqueueRun({ id: "g1", pipeline: "p", projectId: "proj", queuedAt: 1, routing: { requiredLabels: ["gpu"] } });
    await s.enqueueRun({ id: "g2", pipeline: "p", projectId: "proj", queuedAt: 2, routing: { requiredLabels: ["gpu"] } });
    await s.enqueueRun({ id: "plain", pipeline: "p", projectId: "proj", queuedAt: 3 });

    expect(await claim(s, "w1", ["gpu"])).toBe("g1"); // gpu pool now at its quota of 1
    expect(await claim(s, "w2", ["gpu"])).toBe("plain"); // g2 deferred (pool full); plain unaffected
    expect(await claim(s, "w3", ["gpu"])).toBeNull(); // only g2 left, still over quota

    await s.finishRun("g1", { status: "success", exitCode: 0, finishedAt: 10, durationMs: 1 });
    expect(await claim(s, "w4", ["gpu"])).toBe("g2"); // pool freed
    await s.close();
  });

  it("preserves a specialist worker: a generic run a non-specialist can take is deferred", async () => {
    const s = await store();
    await s.setMeta("scheduling_specialized", JSON.stringify({ capabilities: ["gpu"] }));
    await addWorker(s, "cpuW", ["linux"]); // live non-specialist with a free slot
    await s.enqueueRun({ id: "plain", pipeline: "p", projectId: "proj", queuedAt: 1 });

    // The gpu specialist defers — the cpu worker can run this generic job.
    expect(await claim(s, "gpuW", [], ["gpu", "linux"])).toBeNull();
    // …and the non-specialist claims it.
    expect(await claim(s, "cpuW", [], ["linux"])).toBe("plain");
    await s.close();
  });

  it("does not starve: a specialist claims a generic run when no alternative capacity exists", async () => {
    const s = await store();
    await s.setMeta("scheduling_specialized", JSON.stringify({ capabilities: ["gpu"] }));
    await s.enqueueRun({ id: "plain", pipeline: "p", projectId: "proj", queuedAt: 1 });
    // No other workers → nothing to preserve for → the specialist takes it.
    expect(await claim(s, "gpuW", [], ["gpu"])).toBe("plain");
    await s.close();
  });

  it("never defers a run that needs the worker's specialty", async () => {
    const s = await store();
    await s.setMeta("scheduling_specialized", JSON.stringify({ capabilities: ["gpu"] }));
    await addWorker(s, "cpuW", ["linux"]); // a free non-specialist exists…
    await s.enqueueRun({ id: "needsGpu", pipeline: "p", projectId: "proj", queuedAt: 1, routing: { requiredCapabilities: ["gpu"] } });
    // …but the run needs gpu, so the specialist is exactly who should run it.
    expect(await claim(s, "gpuW", [], ["gpu"])).toBe("needsGpu");
    await s.close();
  });
});
