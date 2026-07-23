import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openRunStore, type ProjectRow, type RunStore, type StepExecutor } from "@flowwright/runtime";
import { createRunQueue, createWorkerPool, hashToken, type WorkerPool } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

const coreDir = dirname(dirname(createRequire(import.meta.url).resolve("@flowwright/core")));

let work: string;
let store: RunStore;
let repo: string;
let srv: TestServer | undefined;

const PIPELINE = `import { pipeline, stage, sh } from "@flowwright/core";
export default pipeline({ name: "q-app", stages: [
  stage("Build", async () => { await sh([process.execPath, "-e", "process.stdout.write('ran')"]); }),
] });
`;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-queue-"));
  store = await openRunStore(join(work, "state.db"));
  repo = join(work, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "pipeline.ts"), PIPELINE);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: repo });
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

function project(over: Partial<ProjectRow> = {}): ProjectRow {
  return {
    id: "proj-1",
    workspaceId: "ws-default", name: "app",
    repo,
    branch: null,
    file: "pipeline.ts",
    setup: `mkdir -p node_modules/@flowwright && ln -s ${coreDir} node_modules/@flowwright/core`,
    schedule: null,
    archived: false,
    createdAt: 0,
    requiredLabels: [],
    requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [],
    ...over,
    slug: over.slug ?? (over.id ?? "proj-1"),
  };
}

function makeQueue(concurrency: number) {
  let n = 0;
  return createRunQueue({ store, logsRoot: join(work, "runs"), concurrency, pollMs: 15, genId: () => `r${++n}` });
}

describe("run queue", () => {
  it("decouples trigger from execution: a run is persisted as queued before any worker starts", async () => {
    store.addProject(project());
    const q = makeQueue(1);

    const runId = await q.enqueue(project());
    // Synchronously after enqueue (pump is deferred), the run exists but is queued.
    expect((await store.getRun(runId))?.status).toBe("queued");
    expect((await q.stats())).toMatchObject({ queued: 1, running: 0 });

    await q.onIdle();
    expect((await store.getRun(runId))?.status).toBe("success");
    expect((await q.stats())).toMatchObject({ queued: 0, running: 0 });
  });

  it("bounds concurrency: extra jobs wait in the queue", async () => {
    const p = project();
    store.addProject(p);
    const q = makeQueue(1);
    const a = await q.enqueue(p);
    const b = await q.enqueue(p);
    // Both work items are present and the cap is 1, so they can never both run at
    // once. (With an async store, claiming may begin during the awaits above, so
    // assert the durable invariant — total work present + cap respected — rather
    // than an exact mid-flight queued count.)
    const s = await q.stats();
    expect(s.queued + s.running).toBe(2);
    expect(s.running).toBeLessThanOrEqual(1);

    await q.onIdle();
    expect((await store.getRun(a))?.status).toBe("success");
    expect((await store.getRun(b))?.status).toBe("success");
  });

  it("marks a run whose checkout fails as failed", async () => {
    const p = project({ repo: join(work, "no-such-repo") }); // git clone fails
    store.addProject(p);
    const q = makeQueue(1);
    const runId = await q.enqueue(p);
    await q.onIdle();
    expect((await store.getRun(runId))?.status).toBe("failed");
  });

  it("attributes a run via the triggeredBy passed to enqueue", async () => {
    store.addProject(project());
    const q = makeQueue(1);
    const runId = await q.enqueue(project(), "webhook:github");
    // recorded on the queued row immediately, and preserved across queued→running
    expect((await store.getRun(runId))?.triggeredBy).toBe("webhook:github");
    await q.onIdle();
    expect((await store.getRun(runId))).toMatchObject({ status: "success", triggeredBy: "webhook:github" });
  });

  it("auto-claims a queued run left over from a previous process", async () => {
    store.addProject(project());
    store.enqueueRun({ id: "orphan", pipeline: "app", projectId: "proj-1", queuedAt: 1 });

    const q = makeQueue(1); // no recover() call needed — workers just claim it
    await q.onIdle();
    expect((await store.getRun("orphan"))?.status).toBe("success");
  });

  it("requeues and reruns a run abandoned by a crashed worker (expired lease)", async () => {
    store.addProject(project());
    store.enqueueRun({ id: "stale", pipeline: "app", projectId: "proj-1", queuedAt: 1 });
    // A worker claimed it, then died: status running with a lease already in the past.
    expect((await store.claimNextRun({ workerId: "dead", labels: [], capabilities: [], leaseMs: 1, now: 1 }))?.id).toBe("stale");
    expect((await store.getRun("stale"))?.status).toBe("running");

    // A fresh pool reaps the expired lease on start and reruns it.
    const q = makeQueue(1);
    await q.onIdle();
    expect((await store.getRun("stale"))?.status).toBe("success");
  });

  it("shares one queue across two worker pools (distributed execution)", async () => {
    store.addProject(project());
    for (let i = 0; i < 4; i++) store.enqueueRun({ id: `d${i}`, pipeline: "app", projectId: "proj-1", queuedAt: i });
    const secondStore = await openRunStore(join(work, "state.db"));
    const ran: Record<string, number> = { a: 0, b: 0 };
    const mk = (tag: string, workerStore: RunStore): WorkerPool =>
      createWorkerPool({
        store: workerStore,
        logsRoot: join(work, "runs"),
        concurrency: 1,
        pollMs: 10,
        workerId: tag,
        emit: (_id, e) => {
          if (e.type === "run.result") ran[tag] = (ran[tag] ?? 0) + 1;
        },
      });
    const a = mk("a", store);
    const b = mk("b", secondStore);
    try {
      a.start();
      b.start();
      await waitFor(async () => (await store.countQueued()) === 0 && a.active() === 0 && b.active() === 0);
      await Promise.all([a.stop(), b.stop()]);
    } finally {
      await Promise.all([a.stop(), b.stop()]);
      secondStore.close();
    }

    for (let i = 0; i < 4; i++) expect((await store.getRun(`d${i}`))?.status).toBe("success");
    expect((ran.a ?? 0) + (ran.b ?? 0)).toBe(4);
    expect(ran.a).toBeGreaterThan(0);
    expect(ran.b).toBeGreaterThan(0);
  });

  it("stops claiming, cancels active execution, and waits before resolving", async () => {
    const p = project();
    store.addProject(p);
    store.enqueueRun({ id: "active", pipeline: "app", projectId: p.id, queuedAt: 1 });
    store.enqueueRun({ id: "waiting", pipeline: "app", projectId: p.id, queuedAt: 2 });

    let entered = false;
    let aborted = false;
    const executor: StepExecutor = {
      run: (_step, ctx) =>
        new Promise((resolve) => {
          entered = true;
          ctx.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              setTimeout(() => resolve({ status: "cancelled", exitCode: null }), 30);
            },
            { once: true },
          );
        }),
    };
    const pool = createWorkerPool({
      store,
      logsRoot: join(work, "runs"),
      concurrency: 1,
      pollMs: 10,
      workerId: "shutdown-test",
      executor,
    });
    await pool.start();
    await waitFor(() => entered);

    let stopped = false;
    const stopping = pool.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(aborted).toBe(true);
    expect(stopped).toBe(false);

    await stopping;
    expect(pool.active()).toBe(0);
    expect((await store.getRun("active"))?.status).toBe("cancelled");
    expect((await store.getRun("waiting"))?.status).toBe("queued");
  });

  it("registers in the inventory, drains to stop claiming, and deregisters on stop", async () => {
    const p = project();
    store.addProject(p);
    const pool = createWorkerPool({ store, logsRoot: join(work, "runs"), concurrency: 1, pollMs: 10, heartbeatMs: 25, workerId: "wd", labels: ["test"] });
    await pool.start();

    // registered synchronously on start
    expect((await store.listWorkers())).toMatchObject([{ id: "wd", concurrency: 1, labels: ["test"], active: 0 }]);

    // drain it; the heartbeat picks it up, then a queued run is NOT claimed
    store.setWorkerDraining("wd", true);
    await new Promise((r) => setTimeout(r, 90));
    store.enqueueRun({ id: "x1", pipeline: "app", projectId: p.id, queuedAt: 1 });
    await new Promise((r) => setTimeout(r, 250));
    expect((await store.getRun("x1"))?.status).toBe("queued"); // left in the queue while draining

    await pool.stop();
    expect((await store.listWorkers())).toEqual([]); // deregistered
  });

  it("cancels a running run when cancellation is requested (cross-process signal)", async () => {
    const p = project();
    store.addProject(p);
    store.enqueueRun({ id: "c1", pipeline: "app", projectId: p.id, queuedAt: 1 });

    let entered = false;
    const executor: StepExecutor = {
      run: (_step, ctx) =>
        new Promise((resolve) => {
          entered = true;
          ctx.signal.addEventListener("abort", () => resolve({ status: "cancelled", exitCode: null }), { once: true });
        }),
    };
    const pool = createWorkerPool({ store, logsRoot: join(work, "runs"), concurrency: 1, pollMs: 10, cancelPollMs: 20, workerId: "canceller", executor });
    await pool.start();
    await waitFor(() => entered);

    // requested by "another process" — the worker observes it via the store
    expect(await store.requestCancel("c1", Date.now())).toMatchObject({ outcome: "cancelling" });
    await waitFor(async () => (await store.getRun("c1"))?.status === "cancelled");
    await pool.stop();

    expect((await store.getRun("c1"))?.status).toBe("cancelled");
    expect((await store.getRunEvents("c1")).some((e) => e.type === "run.finished")).toBe(true);
  });
});

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("run server queue integration", () => {
  let queue: ReturnType<typeof createRunQueue>;

  async function start(concurrency = 2, authMode: "required" | "disabled" = "disabled"): Promise<string> {
    let n = 0;
    queue = createRunQueue({ store, logsRoot: join(work, "runs"), concurrency, pollMs: 15, genId: () => `r${++n}` });
    srv = await startTestServer({ store, logsRoot: join(work, "runs"), queue, authMode });
    return srv.base;
  }

  it("returns 202 queued for a non-streaming manual run", async () => {
    store.addProject(project());
    const base = await start();
    const res = await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" });
    expect(res.status).toBe(202);
    expect((await res.json()) as unknown).toMatchObject({ status: "queued" });
    await queue.onIdle(); // let the run finish before the store closes
  });

  it("reports a 1-based queue position for queued runs", async () => {
    store.addProject(project());
    const base = await start(0); // enqueue-only → the runs stay queued
    const a = ((await (await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" })).json()) as { runId: string }).runId;
    const b = ((await (await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" })).json()) as { runId: string }).runId;
    expect(((await (await fetch(`${base}/api/runs/${a}`)).json()) as { queuePosition: number }).queuePosition).toBe(1);
    expect(((await (await fetch(`${base}/api/runs/${b}`)).json()) as { queuePosition: number }).queuePosition).toBe(2);
  });

  it("retains the worker that ran a completed run (for display)", async () => {
    store.addProject(project());
    const base = await start();
    const { runId } = (await (await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" })).json()) as { runId: string };
    await queue.onIdle();
    const detail = (await (await fetch(`${base}/api/runs/${runId}`)).json()) as { run: { workerId: string | null; status: string }; queuePosition: number | null };
    expect(detail.run.status).toBe("success");
    expect(detail.run.workerId).toBeTruthy();
    expect(detail.queuePosition).toBeNull();
  });

  it("cancels a queued run via POST /api/runs/:id/cancel", async () => {
    store.addProject(project());
    const base = await start(0); // enqueue-only → the run stays queued
    const { runId } = (await (await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" })).json()) as { runId: string };
    const res = await fetch(`${base}/api/runs/${runId}/cancel`, { method: "POST" });
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toMatchObject({ outcome: "cancelled", status: "cancelled" });
    expect((await store.getRun(runId))?.status).toBe("cancelled");
    expect((await fetch(`${base}/api/runs/missing/cancel`, { method: "POST" })).status).toBe(404);
  });

  it("retries a terminal project run as a new run for the same project", async () => {
    store.addProject(project());
    const base = await start();
    const { runId } = (await (await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" })).json()) as { runId: string };
    await queue.onIdle();
    expect((await store.getRun(runId))?.status).toBe("success");

    const res = await fetch(`${base}/api/runs/${runId}/retry`, { method: "POST" });
    expect(res.status).toBe(202);
    const { runId: newId } = (await res.json()) as { runId: string };
    expect(newId).not.toBe(runId);
    await queue.onIdle();
    expect((await store.getRun(newId))).toMatchObject({ projectId: "proj-1", status: "success", triggeredBy: "retry:anonymous" });

    // unknown → 404; a non-project (uploaded) run → 409
    expect((await fetch(`${base}/api/runs/missing/retry`, { method: "POST" })).status).toBe(404);
    store.startRun({ id: "noproj", pipeline: "p", startedAt: 1 });
    store.finishRun("noproj", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
    expect((await fetch(`${base}/api/runs/noproj/retry`, { method: "POST" })).status).toBe(409);
  });

  it("attributes a manual run to the authenticated caller", async () => {
    store.addProject(project());
    store.addUser({ id: "u-bob", name: "bob", tokenHash: hashToken("fw_bob"), role: "member", createdAt: 1 });
    // bob operates runs as a member of the project's workspace.
    await store.setWorkspaceMember({ workspaceId: "ws-default", userId: "u-bob", role: "workspace_member", createdAt: 1 });
    const base = await start(2, "required"); // auth enforced
    const res = await fetch(`${base}/api/projects/proj-1/run`, { method: "POST", headers: { authorization: "Bearer fw_bob" } });
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as { runId: string };
    expect((await store.getRun(runId))?.triggeredBy).toBe("bob");
    await queue.onIdle();
    expect((await store.getRun(runId))?.status).toBe("success");
  });

  it("streams a queued run to completion over SSE", async () => {
    store.addProject(project());
    const base = await start();
    const res = await fetch(`${base}/api/projects/proj-1/run`, { method: "POST", headers: { accept: "text/event-stream" } });
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const events = (await res.text())
      .split("\n\n")
      .map((b) => b.split("\n").find((l) => l.startsWith("data:")))
      .filter((l): l is string => l !== undefined)
      .map((l) => JSON.parse(l.slice(5).trim()) as { type: string; line?: string; status?: string });

    expect(events.find((e) => e.type === "phase" && e.line === "queued")).toBeTruthy();
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["run.started", "run.finished", "run.result"]));
    expect(events.find((e) => e.type === "run.result")).toMatchObject({ status: "success" });
    await queue.onIdle();
  });

  it("resizes the in-process worker pool at runtime", async () => {
    store.addProject(project());
    const base = await start(0); // delegated: no in-process claim-loops
    expect((await queue.stats()).concurrency).toBe(0);

    queue.setConcurrency(2);
    expect((await queue.stats()).concurrency).toBe(2);

    // With loops now running, an enqueued run is claimed and executes to completion.
    const { runId } = (await (await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" })).json()) as { runId: string };
    await queue.onIdle();
    expect((await store.getRun(runId))?.status).toBe("success");

    queue.setConcurrency(0); // back to enqueue-only
    expect((await queue.stats()).concurrency).toBe(0);
  });

  it("persists a durable ordered event log readable via the cursor API", async () => {
    store.addProject(project());
    const base = await start();
    const { runId } = (await (await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" })).json()) as { runId: string };
    await queue.onIdle();

    // Full catch-up: the whole ordered log, marked done at a terminal status.
    type EventsResp = { events: Array<{ sequence: number; type: string }>; cursor: number; status: string; done: boolean };
    const full = (await (await fetch(`${base}/api/runs/${runId}/events`)).json()) as EventsResp;
    expect(full.done).toBe(true);
    expect(full.status).toBe("success");
    expect(full.events.map((e) => e.sequence)).toEqual(full.events.map((_, i) => i + 1)); // monotonic 1..n
    const types = full.events.map((e) => e.type);
    expect(types[0]).toBe("run.started");
    expect(types[types.length - 1]).toBe("run.finished");

    // Reconnect with a cursor: only newer events, no duplicates.
    const mid = Math.floor(full.cursor / 2);
    const tail = (await (await fetch(`${base}/api/runs/${runId}/events?after=${mid}`)).json()) as EventsResp;
    expect(tail.events.every((e) => e.sequence > mid)).toBe(true);
    expect(tail.cursor).toBe(full.cursor);

    // Caught up to the end → nothing new.
    const none = (await (await fetch(`${base}/api/runs/${runId}/events?after=${full.cursor}`)).json()) as EventsResp;
    expect(none.events).toEqual([]);
    expect(none.done).toBe(true);
  });

  it("streams the durable log live over SSE and resumes from a cursor", async () => {
    store.addProject(project());
    const base = await start();
    const { runId } = (await (await fetch(`${base}/api/projects/proj-1/run`, { method: "POST" })).json()) as { runId: string };

    // Connect immediately (run still queued/cloning): catch-up + live until done.
    const live = await readEventStream(`${base}/api/runs/${runId}/events`);
    expect(live.ids).toEqual(live.ids.map((_, i) => i + 1)); // contiguous 1..n
    expect(live.types[0]).toBe("run.started");
    expect(live.types).toContain("run.finished");
    expect(live.done).toMatchObject({ status: "success" });
    await queue.onIdle();

    // Reconnect from the middle (query cursor) → only newer events, still ends done.
    const mid = Math.floor(live.ids.length / 2);
    const viaQuery = await readEventStream(`${base}/api/runs/${runId}/events?after=${mid}`);
    expect(viaQuery.ids.every((s) => s > mid)).toBe(true);
    expect(viaQuery.done).toMatchObject({ status: "success" });

    // Reconnect via the standard EventSource header → same resume semantics.
    const viaHeader = await readEventStream(`${base}/api/runs/${runId}/events`, { "last-event-id": String(mid) });
    expect(viaHeader.ids).toEqual(viaQuery.ids);
  });
});

/** Read an SSE stream, collecting event ids/types until the `done`/`error` frame. */
async function readEventStream(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ ids: number[]; types: string[]; done: { status?: string } | null }> {
  const res = await fetch(url, { headers: { accept: "text/event-stream", ...headers } });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const ids: number[] = [];
  const types: string[] = [];
  let done: { status?: string } | null = null;

  outer: for (;;) {
    const { done: streamDone, value } = await reader.read();
    if (streamDone) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 2);
      if (frame.startsWith(":")) continue; // keep-alive comment
      const fields: Record<string, string> = {};
      for (const line of frame.split("\n")) {
        const i = line.indexOf(":");
        fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      if (fields.event === "done" || fields.event === "error") {
        done = JSON.parse(fields.data ?? "{}") as { status?: string };
        break outer;
      }
      if (fields.id !== undefined) ids.push(Number(fields.id));
      if (fields.event !== undefined) types.push(fields.event);
    }
  }
  await reader.cancel().catch(() => {});
  return { ids, types, done };
}
