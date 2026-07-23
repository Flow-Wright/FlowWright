import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createInProcessEventNotifier, notifyOnAppend } from "../src/event-notifier.js";
import { serveRunEvents } from "../src/dashboard.js";

describe("createInProcessEventNotifier", () => {
  it("dispatches notify to subscribers and stops after unsubscribe", () => {
    const n = createInProcessEventNotifier();
    let a = 0;
    let b = 0;
    const offA = n.subscribe("r1", () => a++);
    n.subscribe("r1", () => b++);
    n.subscribe("r2", () => a++); // different run — unaffected by r1 notifies

    n.notify("r1");
    expect([a, b]).toEqual([1, 1]);
    offA();
    n.notify("r1");
    expect([a, b]).toEqual([1, 2]); // a unsubscribed, b still gets it
    n.notify("nobody"); // no subscribers — no throw
  });
});

describe("notifyOnAppend", () => {
  let dir: string;
  let store: RunStore;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-notify-"));
    store = await openRunStore(join(dir, "s.db"));
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("pings the notifier after a durable append (and still persists the event)", async () => {
    const n = createInProcessEventNotifier();
    const fired: string[] = [];
    n.subscribe("r1", () => fired.push("r1"));
    const wrapped = notifyOnAppend(store, n);

    await wrapped.appendRunEvent({ runId: "r1", type: "log", emittedAt: 1, payload: { a: 1 } });
    expect(fired).toEqual(["r1"]); // notified
    expect((await store.getRunEvents("r1", 0, 10)).map((e) => e.sequence)).toEqual([1]); // durably written
  });
});

// A minimal SSE sink: capture every chunk written to the response.
function fakeStream(): { req: EventEmitter & { headers: Record<string, string>; url: string }; res: { chunks: string[]; ended: boolean; writableEnded: boolean; destroyed: boolean; on(): void; writeHead(): void; write(c: string): boolean; end(): void } } {
  const req = Object.assign(new EventEmitter(), { headers: { accept: "text/event-stream" } as Record<string, string>, url: "/" });
  const res = {
    chunks: [] as string[],
    ended: false,
    writableEnded: false,
    destroyed: false,
    on(): void {},
    writeHead(): void {},
    write(c: string): boolean {
      res.chunks.push(c);
      return true;
    },
    end(): void {
      res.ended = true;
      res.writableEnded = true;
    },
  };
  return { req, res };
}

const waitFor = async (cond: () => boolean, ms = 1500): Promise<void> => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("serveRunEvents — notifier-driven SSE", () => {
  let dir: string;
  let store: RunStore;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-sse-"));
    store = await openRunStore(join(dir, "s.db"));
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("delivers an appended event promptly via notify (well under the 2s safety poll)", async () => {
    const n = createInProcessEventNotifier();
    const wrapped = notifyOnAppend(store, n);
    await wrapped.startRun({ id: "run1", pipeline: "p", startedAt: 1 });

    const { req, res } = fakeStream();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    void serveRunEvents(req as any, res as any, wrapped, "run1", undefined, n);
    await new Promise((r) => setTimeout(r, 20)); // let the initial drain run (no events yet)
    expect(res.chunks.join("")).not.toContain('"hello"');

    // Append via the wrapped store → notify → the stream wakes and writes it.
    await wrapped.appendRunEvent({ runId: "run1", type: "step.output", emittedAt: 2, payload: { msg: "hello" } });
    await waitFor(() => res.chunks.join("").includes('"hello"'));
    expect(res.chunks.join("")).toContain("id: 1"); // carries the durable sequence for replay
    req.emit("close"); // client disconnects
  });

  it("replays only events after the Last-Event-ID cursor (no gaps, no dupes)", async () => {
    const n = createInProcessEventNotifier();
    const wrapped = notifyOnAppend(store, n);
    await wrapped.startRun({ id: "run2", pipeline: "p", startedAt: 1 });
    for (let i = 0; i < 3; i++) await wrapped.appendRunEvent({ runId: "run2", type: "log", emittedAt: i, payload: { i } });

    const { req, res } = fakeStream();
    req.headers["last-event-id"] = "2"; // reconnect after seq 2
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    void serveRunEvents(req as any, res as any, wrapped, "run2", undefined, n);
    await waitFor(() => res.chunks.join("").includes("id: 3"));
    const body = res.chunks.join("");
    expect(body).toContain("id: 3");
    expect(body).not.toContain("id: 1"); // already seen — not replayed
    expect(body).not.toContain("id: 2");
    req.emit("close");
  });
});
