import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileLogStore, openRunStore, type RunStore, type StageRow } from "@flowwright/runtime";
import type { StageLogChunkDto } from "@flowwright/api-contract";
import { createDashboardHandler } from "../src/dashboard.js";
import { MAX_INLINE_LOG, readStageLogChunk, readStageLogTail } from "../src/logs.js";

let dir: string;
let logsRoot: string;
let store: RunStore;
let server: Server;
let base: string;

function stage(over: Partial<StageRow> = {}): StageRow {
  return { runId: "r1", stageId: "build", name: "Build", status: "success", durationMs: 5, attempts: 1, orderIndex: 0, startedAt: 1, finishedAt: 6, ...over };
}

async function writeLog(runId: string, stageId: string, content: string): Promise<void> {
  const logDir = join(logsRoot, runId, "logs");
  await mkdir(logDir, { recursive: true });
  await writeFile(join(logDir, `${stageId}.log`), content);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-logs-"));
  logsRoot = join(dir, "runs");
  store = await openRunStore(join(dir, "state.db"));
  store.startRun({ id: "r1", pipeline: "p", startedAt: 1 });
  store.finishRun("r1", { status: "success", exitCode: 0, finishedAt: 6, durationMs: 5 });
  store.addStage(stage());
  server = createServer(createDashboardHandler(store, logsRoot));
  await new Promise<void>((res) => server.listen(0, res));
  const addr = server.address();
  base = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterEach(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("log file access (unit)", () => {
  it("reads a whole small log inline, untruncated", async () => {
    await writeLog("r1", "build", "hello\nworld\n");
    const tail = await readStageLogTail(new FileLogStore(logsRoot), "r1", "build");
    expect(tail).toEqual({ content: "hello\nworld\n", size: 12, truncated: false });
  });

  it("keeps only the trailing slice of an oversized log", async () => {
    const big = "x".repeat(MAX_INLINE_LOG + 5000);
    await writeLog("r1", "build", big);
    const tail = await readStageLogTail(new FileLogStore(logsRoot), "r1", "build");
    expect(tail?.truncated).toBe(true);
    expect(tail?.size).toBe(big.length);
    expect(tail?.content.length).toBe(MAX_INLINE_LOG);
  });

  it("pages a log by byte offset until eof", async () => {
    await writeLog("r1", "build", "abcdefghij"); // 10 bytes
    const ls = new FileLogStore(logsRoot);
    const first = await readStageLogChunk(ls, "r1", "build", 0, 4);
    expect(first).toMatchObject({ offset: 0, content: "abcd", nextOffset: 4, size: 10, eof: false });
    const second = await readStageLogChunk(ls, "r1", "build", first.nextOffset, 4);
    expect(second).toMatchObject({ offset: 4, content: "efgh", nextOffset: 8, eof: false });
    const third = await readStageLogChunk(ls, "r1", "build", second.nextOffset, 4);
    expect(third).toMatchObject({ offset: 8, content: "ij", nextOffset: 10, eof: true });
  });

  it("returns an empty eof chunk for a missing log", async () => {
    const chunk = await readStageLogChunk(new FileLogStore(logsRoot), "r1", "missing", 0, 100);
    expect(chunk).toMatchObject({ content: "", size: 0, nextOffset: 0, eof: true });
  });
});

describe("log HTTP endpoints", () => {
  it("caps run-detail logs and reports size + truncation", async () => {
    await writeLog("r1", "build", "y".repeat(MAX_INLINE_LOG + 100));
    const detail = (await (await fetch(`${base}/api/runs/r1`)).json()) as {
      logs: Record<string, string>;
      logSizes: Record<string, number>;
      logsTruncated?: Record<string, boolean>;
    };
    expect(detail.logs.build!.length).toBe(MAX_INLINE_LOG);
    expect(detail.logSizes.build).toBe(MAX_INLINE_LOG + 100);
    expect(detail.logsTruncated?.build).toBe(true);
  });

  it("serves a paged stage log slice", async () => {
    await writeLog("r1", "build", "abcdefghij");
    const chunk = (await (await fetch(`${base}/api/runs/r1/stages/build/log?after=2&limit=3`)).json()) as StageLogChunkDto;
    expect(chunk).toMatchObject({ stageId: "build", offset: 2, content: "cde", nextOffset: 5, size: 10, eof: false });
  });

  it("downloads all stage logs as a single attachment", async () => {
    store.addStage(stage({ stageId: "test", name: "Test", orderIndex: 1 }));
    await writeLog("r1", "build", "build-output");
    await writeLog("r1", "test", "test-output");
    const res = await fetch(`${base}/api/runs/r1/logs/download`);
    expect(res.headers.get("content-disposition")).toContain('filename="r1.log"');
    const body = await res.text();
    expect(body).toContain("══ Build (success) ══");
    expect(body).toContain("build-output");
    expect(body).toContain("══ Test (success) ══");
    expect(body).toContain("test-output");
  });

  it("404s log endpoints for an unknown run", async () => {
    expect((await fetch(`${base}/api/runs/nope/logs/download`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs/nope/stages/build/log`)).status).toBe(404);
  });
});
