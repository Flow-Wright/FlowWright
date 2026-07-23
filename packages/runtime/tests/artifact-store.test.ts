import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileArtifactStore } from "../src/artifact-store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "fw-astore-"));
  dirs.push(d);
  return d;
};

const drain = async (s: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

describe("FileArtifactStore", () => {
  it("round-trips put → open (bytes + size) under <root>/<runId>/artifacts", async () => {
    const store = new FileArtifactStore(tmp());
    await store.put("run1", "dist/app.js", Buffer.from("hello"));
    const opened = await store.open("run1", "dist/app.js");
    expect(opened).not.toBeNull();
    expect(opened!.size).toBe(5);
    expect(await drain(opened!.stream)).toBe("hello");
  });

  it("returns null for a missing artifact and rejects path traversal", async () => {
    const store = new FileArtifactStore(tmp());
    expect(await store.open("run1", "nope.txt")).toBeNull();
    expect(await store.open("run1", "../../etc/passwd")).toBeNull();
    await expect(store.put("run1", "../escape", Buffer.from("x"))).rejects.toThrow(/unsafe/);
  });

  it("delete removes all of a run's artifacts", async () => {
    const store = new FileArtifactStore(tmp());
    await store.put("run1", "a.txt", Buffer.from("a"));
    await store.put("run1", "b.txt", Buffer.from("b"));
    await store.delete("run1");
    expect(await store.open("run1", "a.txt")).toBeNull();
    expect(await store.open("run1", "b.txt")).toBeNull();
  });
});
