import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileLogStore } from "../src/log-store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "fw-lstore-"));
  dirs.push(d);
  return d;
};
const drain = async (s: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

describe("FileLogStore", () => {
  it("put → size + range + stream round-trip under <root>/<runId>/logs", async () => {
    const store = new FileLogStore(tmp());
    await store.putStage("r1", "build", Buffer.from("abcdefghij"));
    expect(await store.stageSize("r1", "build")).toBe(10);
    expect((await store.readStageRange("r1", "build", 2, 4)).toString()).toBe("cdef");
    expect((await store.readStageRange("r1", "build", 8, 100)).toString()).toBe("ij"); // clamped to bounds
    const stream = await store.openStage("r1", "build");
    expect(stream).not.toBeNull();
    expect(await drain(stream!)).toBe("abcdefghij");
  });

  it("returns null/empty for a missing stage log", async () => {
    const store = new FileLogStore(tmp());
    expect(await store.stageSize("r1", "nope")).toBeNull();
    expect((await store.readStageRange("r1", "nope", 0, 10)).length).toBe(0);
    expect(await store.openStage("r1", "nope")).toBeNull();
  });

  it("delete removes a run's logs", async () => {
    const store = new FileLogStore(tmp());
    await store.putStage("r1", "build", Buffer.from("x"));
    await store.delete("r1");
    expect(await store.stageSize("r1", "build")).toBeNull();
  });
});
