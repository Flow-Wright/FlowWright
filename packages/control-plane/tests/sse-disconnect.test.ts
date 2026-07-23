/**
 * A client disconnecting mid-stream must never crash the server: `drain` awaits the store between
 * writes, so a late `res.write` can hit an ended socket (ERR_STREAM_WRITE_AFTER_END). The stream
 * must swallow that and keep serving other clients.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, request, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createDashboardHandler } from "../src/dashboard.js";

let dir: string;
let store: RunStore;
let server: Server;
let base: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-sse-"));
  store = await openRunStore(join(dir, "state.db"));
  server = createServer(createDashboardHandler(store, join(dir, "runs")));
  await new Promise<void>((r) => server.listen(0, r));
  const addr = server.address();
  base = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  store.close();
  await rm(dir, { recursive: true, force: true });
});

function emit(runId: string, type: string, payload: Record<string, unknown> = {}): void {
  store.appendRunEvent({ runId, type, emittedAt: 1, payload: { type, ...payload } });
}

describe("SSE client disconnect", () => {
  it("survives a client that drops mid-stream and keeps serving", async () => {
    // A live (non-terminal) run so the stream stays open and keeps draining.
    store.startRun({ id: "r", pipeline: "p", startedAt: 1 });
    emit("r", "run.started");

    // Open a raw connection, then hard-destroy the socket on the first byte.
    await new Promise<void>((resolve) => {
      const req = request(`${base}/api/runs/r/events`, { headers: { accept: "text/event-stream" } }, (res) => {
        res.once("data", () => { req.destroy(); resolve(); });
      });
      req.end();
    });

    // Keep appending while the poll fires → drains write to the now-dead socket.
    for (let i = 0; i < 5; i++) { emit("r", "step.output", { chunk: String(i) }); }
    await new Promise((r) => setTimeout(r, 300));

    // Finish the run, then a fresh client must still stream it to completion — proof the
    // server process did not crash on the write-after-end.
    store.finishRun("r", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
    emit("r", "run.finished", { status: "success", exitCode: 0, durationMs: 1, at: 2 });

    const res = await fetch(`${base}/api/runs/r/events`, { headers: { accept: "text/event-stream" } });
    const text = await res.text();
    expect(text).toContain("event: done");
    expect(text).toContain("run.started");
  });
});
