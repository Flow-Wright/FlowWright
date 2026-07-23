import { describe, it, expect } from "vitest";
import {
  openRunStore,
  type ArtifactRepository,
  type AuditRepository,
  type EventRepository,
  type IdentityRepository,
  type MetaRepository,
  type ProjectRepository,
  type RunRepository,
  type WorkerRepository,
} from "../src/index.js";

describe("repository segregation (CP-0005)", () => {
  it("RunStore stands in for any single-domain repository, and the SQLite impl satisfies each", async () => {
    const store = await openRunStore(":memory:");

    // Compile-time: a consumer can depend on just the domain it needs.
    const runs: RunRepository = store;
    const events: EventRepository = store;
    const projects: ProjectRepository = store;
    const identity: IdentityRepository = store;
    const workers: WorkerRepository = store;
    const audit: AuditRepository = store;
    const meta: MetaRepository = store;
    const artifacts: ArtifactRepository = store;

    // Runtime: each narrow handle really works against the implementation.
    await runs.startRun({ id: "r1", pipeline: "p", startedAt: 1 });
    expect((await runs.getRun("r1"))?.id).toBe("r1");

    await events.appendRunEvent({ runId: "r1", type: "run.started", emittedAt: 1, payload: {} });
    expect(await events.lastEventSequence("r1")).toBe(1);

    await projects.addProject({ id: "p1", workspaceId: "ws-default", slug: "p1", name: "n", repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: null, archived: false, createdAt: 0, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
    expect((await projects.getProject("p1"))?.id).toBe("p1");

    await identity.addUser({ id: "u1", name: "a", tokenHash: "h", role: "admin", createdAt: 0 });
    expect(await identity.countUsers()).toBe(1);

    await workers.registerWorker({ id: "w1", host: "h", pid: 1, concurrency: 1, labels: [], capabilities: [], version: "v", protocol: 1, startedAt: 0, lastSeen: 0 });
    expect((await workers.listWorkers()).map((w) => w.id)).toEqual(["w1"]);

    // listRunsByWorker: a run claimed by a worker is attributed to it.
    await runs.enqueueRun({ id: "r2", pipeline: "p", projectId: "p1", queuedAt: 1 });
    expect((await runs.claimNextRun({ workerId: "w1", labels: [], capabilities: [], leaseMs: 1000, now: 2 }))?.id).toBe("r2");
    expect((await runs.listRunsByWorker("w1")).map((r) => r.id)).toEqual(["r2"]);
    expect(await runs.listRunsByWorker("nope")).toEqual([]);

    await audit.appendAudit({ at: 1, actor: "x", action: "project.create", target: "p1" });
    expect(await audit.listAudit()).toHaveLength(1);

    await meta.setMeta("server_protocol", "1");
    expect(await meta.getMeta("server_protocol")).toBe("1");
    await meta.deleteMeta("server_protocol");
    expect(await meta.getMeta("server_protocol")).toBeNull();

    await artifacts.addArtifact({ runId: "r1", stageId: "build", name: "dist/app.js", sizeBytes: 12, sha256: "abc", createdAt: 0 });
    expect((await artifacts.listArtifacts("r1")).map((a) => a.name)).toEqual(["dist/app.js"]);
    expect(await artifacts.artifactUsage()).toEqual({ count: 1, bytes: 12 });

    await store.close();
  });
});
