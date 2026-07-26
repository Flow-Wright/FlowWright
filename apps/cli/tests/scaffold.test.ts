import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProject, scaffoldPipeline, scaffoldPluginPipeline } from "../src/scaffold.js";
import { initCommand } from "../src/commands.js";
import type { Io } from "../src/io.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-scaffold-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("detectProject", () => {
  it("detects the package manager, name, and known scripts", async () => {
    await writeFile(join(dir, "pnpm-lock.yaml"), "");
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "@acme/web", scripts: { lint: "x", test: "y", build: "z", start: "n" } }));
    const d = detectProject(dir);
    expect(d.packageManager).toBe("pnpm");
    expect(d.lockfile).toBe("pnpm-lock.yaml");
    expect(d.name).toBe("web"); // scope stripped
    expect(d.scripts).toEqual(["lint", "test", "build"]); // known scripts only, ordered
  });

  it("defaults to npm with no lockfile/package.json", () => {
    const d = detectProject(dir);
    expect(d.packageManager).toBe("npm");
    expect(d.hasPackageJson).toBe(false);
    expect(d.scripts).toEqual([]);
  });
});

describe("scaffoldPipeline", () => {
  it("scaffolds install + script stages wired by needs", async () => {
    await writeFile(join(dir, "pnpm-lock.yaml"), "");
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", scripts: { lint: "x", test: "y", build: "z" } }));
    const code = scaffoldPipeline(detectProject(dir));
    expect(code).toContain('await sh(["pnpm","install","--frozen-lockfile"])');
    expect(code).toContain('stage("Lint"');
    expect(code).toContain('await sh(["pnpm","run","lint"])');
    expect(code).toContain('needs: ["install"]');
    expect(code).toContain('stage("Build"');
    expect(code).toContain('needs: ["lint","test"]');
  });

  it("is guaranteed-green: only stages for scripts that exist", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", scripts: { build: "z" } }));
    const code = scaffoldPipeline(detectProject(dir));
    expect(code).toContain('stage("Build"');
    expect(code).not.toContain('stage("Test"');
    expect(code).not.toContain('stage("Lint"');
  });

  it("uses npm ci when an npm lockfile is present", async () => {
    await writeFile(join(dir, "package-lock.json"), "{}");
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", scripts: { test: "y" } }));
    expect(scaffoldPipeline(detectProject(dir))).toContain('await sh(["npm","ci"])');
  });

  it("falls back to a hello stage with no package.json", () => {
    const code = scaffoldPipeline(detectProject(dir));
    expect(code).toContain('stage("Hello"');
    expect(code).toContain("hello from FlowWright");
  });
});

describe("scaffoldPluginPipeline", () => {
  it("builds a namespaced plugin-node pipeline", async () => {
    await writeFile(join(dir, "pnpm-lock.yaml"), "");
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app" }));
    const code = scaffoldPluginPipeline(detectProject(dir));
    expect(code).toContain('import { nodeStages } from "@flowwright/plugin-node"');
    expect(code).toContain('group("ci", nodeStages({ packageManager: "pnpm" }))');
  });
});

describe("initCommand", () => {
  it("writes a repo-aware pipeline.ts and refuses to overwrite", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", scripts: { test: "y" } }));
    const out: string[] = [];
    const io: Io = { out: (s) => out.push(s), err: () => {}, cwd: dir, color: false, json: false, env: {} };

    expect(initCommand(io)).toBe(0);
    expect(await readFile(join(dir, "pipeline.ts"), "utf8")).toContain('stage("Test"');
    expect(out.join("")).toContain("detected: npm · test");

    expect(initCommand(io)).toBe(1); // refuses to overwrite
  });

  it("honours -f and writes to the named file", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app" }));
    const out: string[] = [];
    const io: Io = { out: (s) => out.push(s), err: () => {}, cwd: dir, color: false, json: false, env: {} };

    expect(initCommand(io, false, "custom.ts")).toBe(0);
    expect(await readFile(join(dir, "custom.ts"), "utf8")).toContain("pipeline({");
    expect(existsSync(join(dir, "pipeline.ts"))).toBe(false);
    expect(out.join("")).toContain("flow run -f custom.ts");
  });

  it("--plugins emits a plugin-node pipeline for a Node project", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app" }));
    const io: Io = { out: () => {}, err: () => {}, cwd: dir, color: false, json: false, env: {} };
    expect(initCommand(io, true)).toBe(0);
    expect(await readFile(join(dir, "pipeline.ts"), "utf8")).toContain("@flowwright/plugin-node");
  });
});
