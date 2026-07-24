import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldIgnore, watchProject } from "../src/watch.js";

describe("shouldIgnore", () => {
  it("ignores generated/VCS dirs and keeps source", () => {
    expect(shouldIgnore("node_modules/foo/index.js")).toBe(true);
    expect(shouldIgnore(".git/HEAD")).toBe(true);
    expect(shouldIgnore(".flowwright/state.db")).toBe(true);
    expect(shouldIgnore("packages/core/dist/index.js")).toBe(true);
    expect(shouldIgnore("src/index.ts")).toBe(false);
    expect(shouldIgnore("pipeline.ts")).toBe(false);
  });
});

describe("watchProject", () => {
  it("fires onChange (debounced) when a watched file changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fw-watch-"));
    try {
      let fired = 0;
      const watcher = watchProject(dir, () => fired++, 20);
      await new Promise((r) => setTimeout(r, 80)); // let the watcher initialize
      await writeFile(join(dir, "a.ts"), "x");
      await writeFile(join(dir, "b.ts"), "y"); // burst → debounced to one
      await new Promise((r) => setTimeout(r, 250));
      watcher.close();
      expect(fired).toBeGreaterThanOrEqual(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
