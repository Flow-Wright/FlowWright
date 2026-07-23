/**
 * `/api/metrics` carries a dedicated Prometheus scrape token: on a configured
 * server it is reachable with that token *or* a normal authenticated reader, but
 * never anonymously — and the token unlocks only metrics.
 */
import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { hashToken } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

let dir: string;
let store: RunStore;
let srv: TestServer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-metrics-"));
  store = await openRunStore(join(dir, "state.db"));
  // Configured server (a user exists) + a dedicated scrape token.
  store.addUser({ id: "u1", name: "alice", tokenHash: hashToken("admin-tok"), role: "admin", createdAt: 1 });
  srv = await startTestServer({ store, logsRoot: join(dir, "runs"), cwd: dir, authMode: "required", metricsToken: "scrape-secret" });
});

afterEach(async () => {
  await srv.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
});

const status = (path: string, token?: string): Promise<number> =>
  fetch(`${srv.base}${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : undefined).then((r) => r.status);

describe("GET /api/metrics scrape token", () => {
  it("rejects an anonymous or wrong-token scrape with 401", async () => {
    expect(await status("/api/metrics")).toBe(401);
    expect(await status("/api/metrics", "wrong-token")).toBe(401);
  });

  it("accepts the dedicated scrape token", async () => {
    expect(await status("/api/metrics", "scrape-secret")).toBe(200);
  });

  it("still accepts a normal authenticated reader", async () => {
    expect(await status("/api/metrics", "admin-tok")).toBe(200);
  });

  it("does not let the scrape token unlock any other read", async () => {
    // The token authorizes metrics only — not the rest of the gated read layer.
    expect(await status("/api/queue", "scrape-secret")).toBe(401);
    expect(await status("/api/storage", "scrape-secret")).toBe(401);
    expect(await status("/api/projects", "scrape-secret")).toBe(401);
  });
});
