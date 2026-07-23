import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { ArtifactListDtoSchema, StorageUsageDtoSchema } from "@flowwright/api-contract";
import { startTestServer, type TestServer } from "./start-server.js";

let dir: string;
let logsRoot: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;

async function writeArtifact(runId: string, name: string, content: string): Promise<void> {
  const file = join(logsRoot, runId, "artifacts", name);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-artifacts-"));
  logsRoot = join(dir, "runs");
  store = await openRunStore(join(dir, "state.db"));
  store.startRun({ id: "r1", pipeline: "p", startedAt: 1 });
  store.finishRun("r1", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
  // A collected artifact: bytes on disk + metadata in the store.
  await writeArtifact("r1", "dist/app.js", "console.log(1)");
  store.addArtifact({ runId: "r1", stageId: "build", name: "dist/app.js", sizeBytes: 14, sha256: "deadbeef", createdAt: 5 });
  srv = await startTestServer({ store, logsRoot });
  base = srv.base;
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("artifacts API", () => {
  it("lists a run's artifacts with integrity metadata", async () => {
    const body = await (await fetch(`${base}/api/runs/r1/artifacts`)).json();
    expect(() => ArtifactListDtoSchema.parse(body)).not.toThrow();
    expect(body).toEqual([{ runId: "r1", stageId: "build", name: "dist/app.js", sizeBytes: 14, sha256: "deadbeef", createdAt: 5 }]);
  });

  it("downloads an artifact by name as an attachment", async () => {
    const res = await fetch(`${base}/api/runs/r1/artifacts/dist/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain('filename="app.js"');
    expect(await res.text()).toBe("console.log(1)");
  });

  it("404s a missing artifact and refuses path traversal", async () => {
    expect((await fetch(`${base}/api/runs/r1/artifacts/nope.txt`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs/r1/artifacts/..%2f..%2fstate.db`)).status).toBe(404);
  });

  it("reports aggregate storage usage", async () => {
    const body = await (await fetch(`${base}/api/storage`)).json();
    expect(() => StorageUsageDtoSchema.parse(body)).not.toThrow();
    expect(body).toEqual({ artifacts: { count: 1, bytes: 14 }, cache: { entries: 0, bytes: 0 } });
  });
});
