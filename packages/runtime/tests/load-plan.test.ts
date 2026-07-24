/**
 * A checked-out pipeline resolves the authoring SDK from the *runtime*, not the checkout:
 * loading a pipeline.ts written to a temp dir with NO node_modules must still succeed (the
 * load-child resolve hook redirects `@flowwright/core` to the runtime's built copy). Without the
 * hook this fails with ERR_MODULE_NOT_FOUND — the exact error SCM-triggered runs hit.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlan } from "../src/loader.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "fw-loadplan-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("loadPlan (SDK from runtime)", () => {
  it("loads a pipeline that imports @flowwright/core from a dir with no node_modules", async () => {
    // Real repos ship an ESM package.json; tsx then loads the pipeline as ESM (where the
    // load-child resolve hook applies). No node_modules is written — the SDK comes from the runtime.
    await writeFile(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(
      join(dir, "pipeline.ts"),
      `import { pipeline, stage, sh } from "@flowwright/core";\n` +
        `export default pipeline({ name: "smoke", stages: [ stage("Greet", async () => { await sh(["true"]); }) ] });\n`,
    );
    const plan = await loadPlan(join(dir, "pipeline.ts"));
    expect(plan.name).toBe("smoke");
    expect(plan.stages.length).toBe(1);
  });

  it("loads a non-JS repo pipeline (no package.json → CJS) that imports @flowwright/core", async () => {
    // A Java/Go/Python repo has only a pipeline.ts (no package.json, no node_modules); tsx loads it
    // as CJS. The CJS resolver patch must still supply the SDK from the runtime.
    await writeFile(join(dir, "pipeline.ts"),
      `import { pipeline, stage, sh } from "@flowwright/core";\n` +
        `export default pipeline({ name: "java-ci", stages: [ stage("Build", async () => { await sh(["true"]); }) ] });\n`);
    const plan = await loadPlan(join(dir, "pipeline.ts"));
    expect(plan.name).toBe("java-ci");
    expect(plan.stages.length).toBe(1);
  });

  it("resolves an official plugin the pipeline imports (runtime bundles the plugin set)", async () => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(dir, "pipeline.ts"),
      `import { pipeline, stage, sh } from "@flowwright/core";\n` +
        `import "@flowwright/plugin-git";\n` +
        `export default pipeline({ name: "with-plugin", stages: [ stage("g", async () => { await sh(["true"]); }) ] });\n`);
    const plan = await loadPlan(join(dir, "pipeline.ts"));
    expect(plan.name).toBe("with-plugin");
  });
});
