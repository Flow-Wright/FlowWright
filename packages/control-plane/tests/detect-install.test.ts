/**
 * detectInstall picks a repo's install command from its committed lockfile (so a checked-out
 * project's stages have their deps), and installs nothing when there's no lockfile.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectInstall } from "../src/projects.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "fw-lock-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("detectInstall", () => {
  it("maps each lockfile to its frozen install command", async () => {
    for (const [file, cmd] of [
      ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
      ["yarn.lock", "yarn install --frozen-lockfile"],
      ["package-lock.json", "npm ci"],
    ] as const) {
      const d = await mkdtemp(join(tmpdir(), "fw-lock-"));
      await writeFile(join(d, file), "");
      expect(await detectInstall(d)).toBe(cmd);
      await rm(d, { recursive: true, force: true });
    }
  });

  it("returns empty (skip) when no lockfile is present", async () => {
    expect(await detectInstall(dir)).toBe("");
  });
});
