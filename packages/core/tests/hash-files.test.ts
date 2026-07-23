import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashFiles } from "../src/hash-files.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-hash-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("hashFiles", () => {
  it("is stable for the same content and changes with it", async () => {
    await writeFile(join(dir, "a.txt"), "hello");
    const h1 = await hashFiles("a.txt", { cwd: dir });
    expect(await hashFiles("a.txt", { cwd: dir })).toBe(h1);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
    await writeFile(join(dir, "a.txt"), "world");
    expect(await hashFiles("a.txt", { cwd: dir })).not.toBe(h1);
  });

  it("matches globs and ignores unrelated files", async () => {
    await writeFile(join(dir, "x.lock"), "1");
    await writeFile(join(dir, "y.lock"), "2");
    const h = await hashFiles("*.lock", { cwd: dir });
    await writeFile(join(dir, "z.txt"), "3");
    expect(await hashFiles("*.lock", { cwd: dir })).toBe(h);
  });

  it("supports ** across nested directories", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "a.ts"), "a");
    const h1 = await hashFiles("**/*.ts", { cwd: dir });
    await writeFile(join(dir, "src", "a.ts"), "b");
    expect(await hashFiles("**/*.ts", { cwd: dir })).not.toBe(h1);
  });

  it("returns a stable digest when nothing matches", async () => {
    expect(await hashFiles("none-*.txt", { cwd: dir })).toMatch(/^[0-9a-f]{16}$/);
  });

  it("accepts multiple patterns", async () => {
    await writeFile(join(dir, "a.txt"), "a");
    await writeFile(join(dir, "b.txt"), "b");
    expect(await hashFiles(["a.txt", "b.txt"], { cwd: dir })).toMatch(/^[0-9a-f]{16}$/);
  });
});
