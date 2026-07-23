import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, LATEST_SCHEMA_VERSION, type RunStore } from "@flowwright/runtime";
import { HealthDtoSchema } from "@flowwright/api-contract";
import { startTestServer, type TestServer } from "./start-server.js";
import { createNestHost } from "../src/host.js";

let dir: string;
let store: RunStore;
let srv: TestServer | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-health-"));
  store = await openRunStore(join(dir, "state.db"));
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("health endpoint", () => {
  it("reports ok with uptime, schema version and the store check at /api/health", async () => {
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), version: "9.9.9" });
    const res = await fetch(`${srv.base}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { uptimeMs: number; status: string };
    expect(() => HealthDtoSchema.parse(body)).not.toThrow();
    expect(body).toMatchObject({ status: "ok", schemaVersion: LATEST_SCHEMA_VERSION, version: "9.9.9", checks: { store: "ok" } });
    expect(typeof body.uptimeMs).toBe("number");
  });

  it("answers /healthz too", async () => {
    srv = await startTestServer({ store, logsRoot: join(dir, "runs") });
    expect((await fetch(`${srv.base}/healthz`)).status).toBe(200);
  });

  it("reports degraded + 503 when the store check throws", async () => {
    const broken = { ...store, latestRunId: () => { throw new Error("db down"); } } as RunStore;
    srv = await startTestServer({ store: broken, logsRoot: join(dir, "runs") });
    const res = await fetch(`${srv.base}/api/health`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "degraded", checks: { store: "error" } });
  });
});

describe("createNestHost", () => {
  it("composes a working host and reports startup info", async () => {
    store.addProject({ id: "p1", workspaceId: "ws-default", slug: "p", name: "n", repo: "r", branch: null, file: "pipeline.ts", setup: null, schedule: "* * * * *", createdAt: 0, archived: false, requiredLabels: [], requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [] });
    const host = await createNestHost({ store, logsRoot: join(dir, "runs"), workers: 0, version: "1.2.3", authMode: "disabled" });
    try {
      expect(host.info).toMatchObject({ concurrency: 0, scheduled: 1, webhooksEnabled: false });
      await host.app.listen(0, "127.0.0.1");
      const base = (await host.app.getUrl()).replace("[::1]", "127.0.0.1");
      const health = await (await fetch(`${base}/api/health`)).json();
      expect(health).toMatchObject({ status: "ok", version: "1.2.3" });
      const me = await (await fetch(`${base}/api/me`)).json();
      expect(me).toMatchObject({ open: true });
    } finally {
      await host.shutdown();
    }
  });
});
