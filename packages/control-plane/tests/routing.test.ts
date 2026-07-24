import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createProject, updateProject, type ServiceContext } from "../src/services/index.js";

let work: string;
let store: RunStore;
let ctx: ServiceContext;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-routing-"));
  store = await openRunStore(join(work, "state.db"));
  ctx = { store, logsRoot: join(work, "runs"), env: {}, genId: () => "x", actor: "admin", now: () => 1000 };
});

afterEach(async () => {
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("project routing (control-plane)", () => {
  it("create/update round-trips required worker labels", async () => {
    const created = await createProject(ctx, { name: "api", repo: "r", worker: { requiredLabels: ["gpu", "linux"] } });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.value.id : "";
    if (created.ok) expect(created.value.requiredLabels).toEqual(["gpu", "linux"]);
    expect((await store.getProject(id))?.requiredLabels).toEqual(["gpu", "linux"]);

    const updated = await updateProject(ctx, id, { name: "api", repo: "r", worker: { requiredLabels: ["cpu"] } });
    expect(updated.ok && updated.value.requiredLabels).toEqual(["cpu"]);

    // Omitting worker clears the requirement (same schema drives create+update).
    const cleared = await updateProject(ctx, id, { name: "api", repo: "r" });
    expect(cleared.ok && cleared.value.requiredLabels).toEqual([]);
  });

  it("rejects creating a project whose routing is outside the policy allow-list", async () => {
    const gated: ServiceContext = { ...ctx, policy: { allowedLabels: ["staging"], allowedCapabilities: ["docker"] } };
    const bad = await createProject(gated, { name: "api", repo: "r", worker: { requiredLabels: ["prod"] } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.kind).toBe("forbidden");
    // Within the allow-list it succeeds.
    expect((await createProject(gated, { name: "ok", repo: "r", worker: { requiredLabels: ["staging"], requiredCapabilities: ["docker"] } })).ok).toBe(true);
  });

  it("enqueue snapshots the project's labels; a later project edit does not change the queued run", async () => {
    const created = await createProject(ctx, { name: "api", repo: "r", worker: { requiredLabels: ["gpu"] } });
    const id = created.ok ? created.value.id : "";
    const project = (await store.getProject(id))!;

    // Mimic queue.enqueue: copy the project's routing onto the run at enqueue.
    await store.enqueueRun({ id: "run-1", pipeline: project.name, projectId: project.id, queuedAt: 1, routing: { requiredLabels: project.requiredLabels } });
    expect((await store.getRun("run-1"))?.requiredLabels).toEqual(["gpu"]);

    // Edit the project's routing AFTER the run is queued.
    await updateProject(ctx, id, { name: "api", repo: "r", worker: { requiredLabels: ["cpu"] } });

    // The already-queued run keeps its enqueue-time snapshot.
    expect((await store.getRun("run-1"))?.requiredLabels).toEqual(["gpu"]);
  });
});
