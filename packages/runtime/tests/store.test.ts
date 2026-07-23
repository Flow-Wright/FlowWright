import { describe, it, expect } from "vitest";
import { openRunStore } from "../src/store.js";

describe("openRunStore", () => {
  it("records and reads back a run with stages", async () => {
    const store = await openRunStore(":memory:");
    await store.startRun({ id: "r1", pipeline: "p", startedAt: 1000, gitBranch: "main", gitSha: "abc" });
    await store.addStage({ runId: "r1", stageId: "install", name: "Install", status: "success", durationMs: 10, attempts: 1, orderIndex: 0, startedAt: 1000, finishedAt: 1010 });
    await store.addStage({ runId: "r1", stageId: "test", name: "Test", status: "failed", durationMs: 5, attempts: 2, orderIndex: 1, startedAt: 1010, finishedAt: 1015 });
    await store.finishRun("r1", { status: "failed", exitCode: 2, finishedAt: 1020, durationMs: 20 });

    const run = await store.getRun("r1");
    expect(run).toMatchObject({ id: "r1", pipeline: "p", status: "failed", exitCode: 2, durationMs: 20, gitBranch: "main" });

    const stages = await store.getStages("r1");
    expect(stages.map((s) => s.stageId)).toEqual(["install", "test"]);
    expect(stages[1]).toMatchObject({ status: "failed", attempts: 2, startedAt: 1010, finishedAt: 1015 });
    await store.close();
  });

  it("lists newest-first and tracks the latest run", async () => {
    const store = await openRunStore(":memory:");
    await store.startRun({ id: "a", pipeline: "p", startedAt: 100 });
    await store.startRun({ id: "b", pipeline: "p", startedAt: 200 });
    expect((await store.listRuns()).map((r) => r.id)).toEqual(["b", "a"]);
    expect(await store.latestRunId()).toBe("b");
    expect(await store.getRun("missing")).toBeNull();
    await store.close();
  });

  it("appends a durable, ordered event log and reads it back by cursor", async () => {
    const store = await openRunStore(":memory:");
    await store.appendRunEvent({ runId: "r1", type: "run.started", emittedAt: 1, workerId: "w1", payload: { type: "run.started", at: 1 } });
    await store.appendRunEvent({ runId: "r1", type: "stage.started", emittedAt: 2, workerId: "w1", payload: { type: "stage.started", at: 2 } });
    await store.appendRunEvent({ runId: "r1", type: "run.finished", emittedAt: 3, workerId: "w1", payload: { type: "run.finished", at: 3 } });
    // a different run keeps its own independent sequence
    await store.appendRunEvent({ runId: "r2", type: "run.started", emittedAt: 9, payload: { type: "run.started" } });

    const all = await store.getRunEvents("r1");
    expect(all.map((e) => e.sequence)).toEqual([1, 2, 3]);
    expect(all.map((e) => e.type)).toEqual(["run.started", "stage.started", "run.finished"]);
    expect(all[0]).toMatchObject({ runId: "r1", workerId: "w1", payload: { type: "run.started", at: 1 } });
    expect(await store.lastEventSequence("r1")).toBe(3);

    // reconnect: only events after the cursor come back (no duplicates)
    expect((await store.getRunEvents("r1", 2)).map((e) => e.sequence)).toEqual([3]);
    expect(await store.getRunEvents("r1", 3)).toEqual([]);
    expect((await store.getRunEvents("r2")).map((e) => e.sequence)).toEqual([1]);
    await store.close();
  });

  it("cancels a queued run immediately and flags a running run for its worker", async () => {
    const store = await openRunStore(":memory:");
    await store.enqueueRun({ id: "q", pipeline: "p", projectId: "proj", queuedAt: 1 });
    await store.startRun({ id: "r", pipeline: "p", startedAt: 1, projectId: "proj" });
    await store.startRun({ id: "done", pipeline: "p", startedAt: 1, projectId: "proj" });
    await store.finishRun("done", { status: "success", exitCode: 0, finishedAt: 5, durationMs: 4 });

    // queued → cancelled now (no worker holds it)
    expect(await store.requestCancel("q", 100)).toEqual({ outcome: "cancelled", status: "cancelled" });
    expect(await store.getRun("q")).toMatchObject({ status: "cancelled", exitCode: 130 });
    expect(await store.isCancelRequested("q")).toBe(true);

    // running → flagged; the worker observes isCancelRequested and aborts
    expect(await store.requestCancel("r", 100)).toEqual({ outcome: "cancelling", status: "running" });
    expect((await store.getRun("r"))?.status).toBe("running");
    expect(await store.isCancelRequested("r")).toBe(true);

    // unknown → null; already-terminal → no-op
    expect(await store.requestCancel("nope", 100)).toBeNull();
    expect(await store.requestCancel("done", 100)).toEqual({ outcome: "already-terminal", status: "success" });
    await store.close();
  });

  it("stores and reads back an uploaded run's plan (for replay)", async () => {
    const store = await openRunStore(":memory:");
    expect(await store.getRunPlan("r1")).toBeNull();
    await store.saveRunPlan("r1", '{"version":1,"name":"p","stages":[]}');
    expect(await store.getRunPlan("r1")).toBe('{"version":1,"name":"p","stages":[]}');
    await store.saveRunPlan("r1", '{"v":2}'); // upsert
    expect(await store.getRunPlan("r1")).toBe('{"v":2}');
    await store.close();
  });

  it("appends an immutable audit log and lists newest-first with filters", async () => {
    const store = await openRunStore(":memory:");
    await store.appendAudit({ at: 1, actor: "alice", action: "project.create", target: "p1", details: JSON.stringify({ name: "a" }) });
    await store.appendAudit({ at: 2, actor: "bob", action: "secret.set", target: "p1", details: JSON.stringify({ name: "K" }) });
    await store.appendAudit({ at: 3, actor: "alice", action: "run.cancel", target: "r9" });

    const all = await store.listAudit();
    expect(all.map((a) => a.action)).toEqual(["run.cancel", "secret.set", "project.create"]); // newest first
    expect(all[0]).toMatchObject({ actor: "alice", target: "r9", details: null });
    expect(all[2]?.details).toEqual({ name: "a" });

    expect((await store.listAudit({ target: "p1" })).map((a) => a.action)).toEqual(["secret.set", "project.create"]);
    expect((await store.listAudit({ actor: "alice" })).map((a) => a.action)).toEqual(["run.cancel", "project.create"]);
    expect(await store.listAudit({ limit: 1 })).toHaveLength(1);
    await store.close();
  });

  it("registers workers, heartbeats, drains, and removes them", async () => {
    const store = await openRunStore(":memory:");
    await store.registerWorker({ id: "w1", host: "h", pid: 7, concurrency: 2, labels: ["linux", "gpu"], capabilities: [], version: "1.0", protocol: 1, startedAt: 1, lastSeen: 1 });
    expect(await store.listWorkers()).toMatchObject([{ id: "w1", host: "h", pid: 7, concurrency: 2, labels: ["linux", "gpu"], capabilities: [], version: "1.0", protocol: 1, active: 0, draining: false }]);

    await store.heartbeatWorker("w1", { active: 1, lastSeen: 100 });
    expect((await store.listWorkers())[0]).toMatchObject({ active: 1, lastSeen: 100 });

    expect(await store.getWorkerDraining("w1")).toBe(false);
    expect(await store.setWorkerDraining("w1", true)).toBe(true);
    expect(await store.getWorkerDraining("w1")).toBe(true);
    expect(await store.setWorkerDraining("missing", true)).toBe(false);

    // re-register resets active + draining
    await store.registerWorker({ id: "w1", host: "h", pid: 8, concurrency: 4, labels: [], capabilities: [], version: "1.1", protocol: 1, startedAt: 200, lastSeen: 200 });
    expect((await store.listWorkers())[0]).toMatchObject({ pid: 8, concurrency: 4, active: 0, draining: false });

    expect(await store.removeWorker("w1")).toBe(true);
    expect(await store.listWorkers()).toEqual([]);
    await store.close();
  });

  it("mints, verifies, rotates, and revokes worker identities", async () => {
    const store = await openRunStore(":memory:");
    await store.upsertWorkerIdentity({ name: "prod-1", tokenHash: "hash-a", trustedLabels: ["prod", "linux"], createdAt: 10 });

    // Correct token → the server-assigned trusted labels; last_seen_at is stamped.
    expect(await store.verifyWorkerIdentity("prod-1", "hash-a", 50)).toEqual({ name: "prod-1", trustedLabels: ["prod", "linux"] });
    expect((await store.getWorkerIdentity("prod-1"))?.lastSeenAt).toBe(50);

    // Fail closed: wrong token, unknown name.
    expect(await store.verifyWorkerIdentity("prod-1", "wrong", 60)).toBeNull();
    expect(await store.verifyWorkerIdentity("ghost", "hash-a", 60)).toBeNull();

    // Rotation invalidates the old token, keeps the labels.
    expect(await store.rotateWorkerIdentityToken("prod-1", "hash-b")).toBe(true);
    expect(await store.verifyWorkerIdentity("prod-1", "hash-a", 70)).toBeNull();
    expect((await store.verifyWorkerIdentity("prod-1", "hash-b", 70))?.trustedLabels).toEqual(["prod", "linux"]);

    // Relabel, then revoke (fail closed even with the right token).
    expect(await store.setWorkerIdentityTrustedLabels("prod-1", ["prod"])).toBe(true);
    expect((await store.verifyWorkerIdentity("prod-1", "hash-b", 80))?.trustedLabels).toEqual(["prod"]);
    expect(await store.setWorkerIdentityRevoked("prod-1", true)).toBe(true);
    expect(await store.verifyWorkerIdentity("prod-1", "hash-b", 90)).toBeNull();
    expect((await store.getWorkerIdentity("prod-1"))?.revoked).toBe(true);

    // upsert un-revokes and replaces the token + labels (idempotent provisioning).
    await store.upsertWorkerIdentity({ name: "prod-1", tokenHash: "hash-c", trustedLabels: ["prod", "gpu"], createdAt: 100 });
    expect((await store.verifyWorkerIdentity("prod-1", "hash-c", 110))?.trustedLabels).toEqual(["prod", "gpu"]);
    expect((await store.listWorkerIdentities()).map((i) => i.name)).toEqual(["prod-1"]);

    expect(await store.deleteWorkerIdentity("prod-1")).toBe(true);
    expect(await store.listWorkerIdentities()).toEqual([]);
    await store.close();
  });

  it("stamps worker trust on registration", async () => {
    const store = await openRunStore(":memory:");
    await store.registerWorker({ id: "w1", host: "h", pid: 1, concurrency: 1, labels: ["self"], capabilities: [], version: "v", protocol: 1, startedAt: 1, lastSeen: 1, identity: "prod-1", trusted: true, trustedLabels: ["prod"] });
    expect((await store.listWorkers())[0]).toMatchObject({ identity: "prod-1", trusted: true, trustedLabels: ["prod"], labels: ["self"] });

    // Default (no identity) registers as untrusted with no trusted labels.
    await store.registerWorker({ id: "w2", host: "h", pid: 2, concurrency: 1, labels: ["self"], capabilities: [], version: "v", protocol: 1, startedAt: 1, lastSeen: 1 });
    expect((await store.listWorkers()).find((w) => w.id === "w2")).toMatchObject({ identity: null, trusted: false, trustedLabels: [] });
    await store.close();
  });

  it("stores worker protocol and control-plane meta", async () => {
    const store = await openRunStore(":memory:");
    await store.registerWorker({ id: "w1", host: "h", pid: 1, concurrency: 1, labels: [], capabilities: [], version: "v", protocol: 3, startedAt: 1, lastSeen: 1 });
    expect((await store.listWorkers())[0]?.protocol).toBe(3);

    expect(await store.getMeta("server_protocol")).toBeNull();
    await store.setMeta("server_protocol", "1");
    expect(await store.getMeta("server_protocol")).toBe("1");
    await store.setMeta("server_protocol", "2"); // upsert
    expect(await store.getMeta("server_protocol")).toBe("2");
    await store.close();
  });
});
