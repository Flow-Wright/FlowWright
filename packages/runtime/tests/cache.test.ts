import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCacheStore, cacheUsage } from "../src/cache.js";

let root: string;
let work: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-cache-"));
  work = await mkdtemp(join(tmpdir(), "fw-work-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

describe("FileCacheStore", () => {
  it("saves a directory and restores it elsewhere", async () => {
    const src = join(work, "deps");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "f.txt"), "data");

    const store = new FileCacheStore(join(root, "cache"));
    await store.save("k", src);

    const dest = join(work, "restored");
    expect(await store.restore("k", dest)).toBe(true);
    expect(await readFile(join(dest, "f.txt"), "utf8")).toBe("data");
  });

  it("misses for an unknown key", async () => {
    const store = new FileCacheStore(join(root, "cache"));
    expect(await store.restore("absent", join(work, "x"))).toBe(false);
  });

  it("is a no-op when saving a missing path", async () => {
    const store = new FileCacheStore(join(root, "cache"));
    await store.save("k", join(work, "nope"));
    expect(await store.restore("k", join(work, "x"))).toBe(false);
  });

  it("does not throw saving the same key twice (content-addressed)", async () => {
    const src = join(work, "d");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "a"), "1");
    const store = new FileCacheStore(join(root, "cache"));
    await store.save("k", src);
    await store.save("k", src);
    expect(existsSync(join(root, "cache"))).toBe(true);
  });

  it("reports entry count and total bytes via cacheUsage", async () => {
    const cacheRoot = join(root, "cache");
    expect(cacheUsage(cacheRoot)).toEqual({ entries: 0, bytes: 0 }); // absent root
    const store = new FileCacheStore(cacheRoot);
    const a = join(work, "a");
    const b = join(work, "b");
    await mkdir(a, { recursive: true });
    await writeFile(join(a, "f"), "12345"); // 5 bytes
    await writeFile(b, "xyz"); // 3 bytes (a file)
    await store.save("ka", a);
    await store.save("kb", b);
    expect(cacheUsage(cacheRoot)).toEqual({ entries: 2, bytes: 8 });
  });
});
