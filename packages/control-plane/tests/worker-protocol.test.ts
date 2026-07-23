import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { WORKER_PROTOCOL_VERSION } from "@flowwright/api-contract";
import { createWorkerPool } from "../src/index.js";

let dir: string;
let store: RunStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-wproto-"));
  store = await openRunStore(join(dir, "state.db"));
});

afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

function pool() {
  return createWorkerPool({ store, logsRoot: join(dir, "runs"), concurrency: 1, heartbeatMs: 1_000 });
}

describe("worker protocol preflight", () => {
  it("refuses to start against an incompatible server protocol", async () => {
    await store.setMeta("server_protocol", String(WORKER_PROTOCOL_VERSION + 1));
    const p = pool();
    expect(await p.start()).toBe(false);
    expect(await store.listWorkers()).toEqual([]); // did not register
  });

  it("starts and registers against a compatible server protocol", async () => {
    await store.setMeta("server_protocol", String(WORKER_PROTOCOL_VERSION));
    const p = pool();
    try {
      expect(await p.start()).toBe(true);
      expect((await store.listWorkers()).map((w) => w.protocol)).toEqual([WORKER_PROTOCOL_VERSION]);
    } finally {
      await p.stop();
    }
  });

  it("starts when no server protocol is stamped (single-node bootstrap)", async () => {
    const p = pool();
    try {
      expect(await p.start()).toBe(true);
    } finally {
      await p.stop();
    }
  });
});
