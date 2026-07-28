import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline, stage, sh, buildExecutionPlan } from "@flowwright/core";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { hashToken } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";
import type { NestHostConfig } from "../src/host.js";

let dir: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;

async function start(opts: Partial<NestHostConfig> = {}): Promise<void> {
  srv = await startTestServer({ store, logsRoot: join(dir, "runs"), ...opts });
  base = srv.base;
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const startedAt = Date.now();
  while (!(await cond())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-server-"));
  store = await openRunStore(join(dir, "state.db"));
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("dashboard handler", () => {
  it("404s at / with no web build, and still answers the API", async () => {
    await start();
    // There is no embedded fallback SPA: without apps/web/dist there is nothing
    // to serve at `/`, and the handler declines rather than shipping a stand-in.
    const root = await fetch(`${base}/`);
    expect(root.status).toBe(404);
    expect(await root.json()).toEqual({ error: "not found" });
    expect(await (await fetch(`${base}/api/runs`)).json()).toEqual([]);
  });

  it("serves a built web app from webRoot with SPA fallback", async () => {
    const web = join(dir, "web");
    await mkdir(join(web, "assets"), { recursive: true });
    await writeFile(join(web, "index.html"), "<!doctype html><div id=root></div>");
    await writeFile(join(web, "assets", "app.js"), `export const x = 1;${" ".repeat(2048)}`);
    await start({ webRoot: web });

    // index at /
    expect(await (await fetch(`${base}/`)).text()).toContain('id=root');
    // hashed asset with the right content-type + immutable cache
    const asset = await fetch(`${base}/assets/app.js`);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    const etag = asset.headers.get("etag");
    expect(etag).toBeTruthy();
    expect((await fetch(`${base}/assets/app.js`, { headers: { "if-none-match": etag! } })).status).toBe(304);
    const compressed = await fetch(`${base}/assets/app.js`, { headers: { "accept-encoding": "gzip" } });
    expect(compressed.headers.get("content-encoding")).toBe("gzip");
    expect(compressed.headers.get("vary")).toContain("accept-encoding");
    // unknown client route → SPA shell (index.html)
    expect(await (await fetch(`${base}/runs/abc`)).text()).toContain("id=root");
    // missing asset → 404
    expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
    // encoded path traversal (decodes to ../../) is refused, never leaks a file
    const escaped = await fetch(`${base}/%2e%2e/%2e%2e/package.json`);
    expect(escaped.status).toBe(404);
  });
});

describe("run server (upload + policy + execute)", () => {
  async function planFor(cmd: string) {
    return buildExecutionPlan(pipeline({ name: "remote", stages: [stage("Run", async () => void (await sh.raw(cmd)))] }));
  }

  it("executes an uploaded plan and records it to the shared store", async () => {
    await start({ cwd: dir });
    const plan = await planFor("true");
    const res = await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan }) });
    const data = (await res.json()) as { runId: string; status: string; exitCode: number };
    expect(res.status).toBe(200);
    expect(data.status).toBe("success");
    const runs = (await (await fetch(`${base}/api/runs`)).json()) as Array<{ id: string }>;
    expect(runs.map((r) => r.id)).toContain(data.runId);
  });

  it("persists an uploaded plan and replays its exact IR as a new run", async () => {
    await start({ cwd: dir });
    const up = (await (
      await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan: await planFor("true") }) })
    ).json()) as { runId: string };

    // the upload is marked replayable
    const detail = (await (await fetch(`${base}/api/runs/${up.runId}`)).json()) as { replayable: boolean };
    expect(detail.replayable).toBe(true);

    // replay → a new run for the same IR, attributed replay:*
    const rep = await fetch(`${base}/api/runs/${up.runId}/replay`, { method: "POST" });
    expect(rep.status).toBe(202);
    const { runId: newId } = (await rep.json()) as { runId: string };
    expect(newId).not.toBe(up.runId);
    await waitFor(async () => (await store.getRun(newId))?.status === "success");
    expect((await store.getRun(newId))).toMatchObject({ status: "success", triggeredBy: "replay:anonymous" });

    // a run with no stored plan can't be replayed
    store.startRun({ id: "noplan", pipeline: "p", startedAt: 1 });
    store.finishRun("noplan", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
    expect((await fetch(`${base}/api/runs/noplan/replay`, { method: "POST" })).status).toBe(409);
  });

  it("rejects a plan that violates policy (403) without running it", async () => {
    await start({ cwd: dir, policy: { forbidCommands: ["curl"] } });
    const plan = await planFor("curl http://evil");
    const res = await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan }) });
    expect(res.status).toBe(403);
    const data = (await res.json()) as { violations: Array<{ rule: string }> };
    expect(data.violations[0]?.rule).toBe("forbidCommands");
    expect(await (await fetch(`${base}/api/runs`)).json()).toEqual([]);
  });

  it("rejects an invalid plan (400)", async () => {
    await start({ cwd: dir });
    const res = await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan: { nope: true } }) });
    expect(res.status).toBe(400);
  });

  it("requires a bearer token when one is configured", async () => {
    store.addUser({ id: "u-admin", name: "alice", tokenHash: hashToken("s3cret"), role: "admin", createdAt: 1 });
    await start({ cwd: dir, authMode: "required" });
    const body = JSON.stringify({ plan: await planFor("true") });

    expect((await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body })).status).toBe(401);
    expect(
      (await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer nope" }, body })).status,
    ).toBe(401);
    expect(
      (await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer s3cret" }, body })).status,
    ).toBe(200);
  });

  it("streams events live over SSE when requested", async () => {
    await start({ cwd: dir });
    const res = await fetch(`${base}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ plan: await planFor("true") }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const events = (await res.text())
      .split("\n\n")
      .map((b) => b.split("\n").find((l) => l.startsWith("data:")))
      .filter((l): l is string => l !== undefined)
      .map((l) => JSON.parse(l.slice(5).trim()) as { type: string; exitCode?: number });

    expect(events[0]?.type).toBe("run.accepted");
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["run.started", "stage.finished", "run.finished"]));
    expect(events.find((e) => e.type === "run.result")).toMatchObject({ exitCode: 0 });
  });
});
