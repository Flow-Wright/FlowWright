import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createDashboardHandler } from "../src/dashboard.js";

// the durable, ordered run-event log + cursor catch-up must let a client
// reconnect to a *different* server process (sharing only the store) and resume
// with zero gaps and zero duplicates — and let a process that never executed the
// run tail it live. These two servers over one store stand in for two processes.

let dir: string;
let store: RunStore;
let serverA: Server;
let serverB: Server;
let baseA: string;
let baseB: string;

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; base: string }> {
  const server = createServer(handler);
  await new Promise<void>((res) => server.listen(0, res));
  const addr = server.address();
  return { server, base: `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}` };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-reconnect-"));
  store = await openRunStore(join(dir, "state.db"));
  // Two independent read servers over the same shared store (two processes).
  ({ server: serverA, base: baseA } = await listen(createDashboardHandler(store, join(dir, "runs"))));
  ({ server: serverB, base: baseB } = await listen(createDashboardHandler(store, join(dir, "runs"))));
});

afterEach(async () => {
  await new Promise<void>((res) => serverA.close(() => res()));
  await new Promise<void>((res) => serverB.close(() => res()));
  store.close();
  await rm(dir, { recursive: true, force: true });
});

function emit(runId: string, type: string, payload: Record<string, unknown> = {}): void {
  store.appendRunEvent({ runId, type, emittedAt: 1, payload: { type, ...payload } });
}

describe("cross-process reconnect", () => {
  it("resumes from a cursor on another process with no gaps and no duplicates", async () => {
    // A worker (here, direct appends) records a complete run into the shared store.
    store.startRun({ id: "r", pipeline: "p", startedAt: 1 });
    emit("r", "run.started");
    emit("r", "step.output", { chunk: "a" });
    emit("r", "step.output", { chunk: "b" });
    emit("r", "step.output", { chunk: "c" });
    store.finishRun("r", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
    emit("r", "run.finished", { status: "success", exitCode: 0, durationMs: 1, at: 2 });

    // Client streams the whole log from process A.
    const fromA = await readEventStream(`${baseA}/api/runs/r/events`);
    expect(fromA.ids).toEqual([1, 2, 3, 4, 5]);
    expect(fromA.done).toMatchObject({ status: "success" });

    // The connection drops after event 2; the client reconnects to process B
    // with the standard EventSource Last-Event-ID header.
    const mid = 2;
    const fromB = await readEventStream(`${baseB}/api/runs/r/events`, { "last-event-id": String(mid) });
    expect(fromB.ids).toEqual([3, 4, 5]); // resumes exactly at mid+1 — no duplicate of 2, no gap
    expect(fromB.done).toMatchObject({ status: "success" });

    // The two connections, stitched at the cursor, reconstruct the log exactly once.
    expect([...fromA.ids.slice(0, mid), ...fromB.ids]).toEqual([1, 2, 3, 4, 5]);
  });

  it("tails a live run from a process that never executed it", async () => {
    store.startRun({ id: "r2", pipeline: "p", startedAt: 1 });
    emit("r2", "run.started"); // one event already present when the viewer connects

    // Viewer connects to process B and tails; meanwhile "another process" keeps
    // appending and finishes the run.
    const streaming = readEventStream(`${baseB}/api/runs/r2/events`);
    await new Promise((r) => setTimeout(r, 60));
    emit("r2", "step.output", { chunk: "x" });
    emit("r2", "step.output", { chunk: "y" });
    store.finishRun("r2", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
    emit("r2", "run.finished", { status: "success", exitCode: 0, durationMs: 1, at: 2 });

    const got = await streaming;
    expect(got.ids).toEqual([1, 2, 3, 4]); // contiguous, including events appended after connect
    expect(got.types[0]).toBe("run.started");
    expect(got.done).toMatchObject({ status: "success" });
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
