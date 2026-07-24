/**
 * Repo-aware `flow init`. Detects the package manager and the npm scripts that
 * actually exist, and scaffolds a `pipeline.ts` that mirrors the project — so the
 * first `flow run` is green (no stages referencing scripts that don't exist).
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export type PackageManager = "npm" | "pnpm" | "yarn";

export interface DetectedProject {
  name: string;
  packageManager: PackageManager;
  lockfile: string | null;
  /** Known scripts present in package.json, in a sensible order. */
  scripts: string[];
  hasPackageJson: boolean;
}

const LOCKFILES: Array<{ pm: PackageManager; file: string }> = [
  { pm: "pnpm", file: "pnpm-lock.yaml" },
  { pm: "yarn", file: "yarn.lock" },
  { pm: "npm", file: "package-lock.json" },
];
const KNOWN_SCRIPTS = ["lint", "typecheck", "test", "build"];

export function detectProject(dir: string): DetectedProject {
  let packageManager: PackageManager = "npm";
  let lockfile: string | null = null;
  for (const { pm, file } of LOCKFILES) {
    if (existsSync(join(dir, file))) {
      packageManager = pm;
      lockfile = file;
      break;
    }
  }

  let name = basename(dir) || "app";
  let scripts: string[] = [];
  let hasPackageJson = false;

  const pkgPath = join(dir, "package.json");
  if (existsSync(pkgPath)) {
    hasPackageJson = true;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: string;
        scripts?: Record<string, string>;
        packageManager?: string;
      };
      if (typeof pkg.name === "string" && pkg.name.length > 0) name = pkg.name.replace(/^@[^/]+\//, "");
      const all = pkg.scripts ?? {};
      scripts = KNOWN_SCRIPTS.filter((s) => typeof all[s] === "string");
      const field = pkg.packageManager;
      if (field?.startsWith("pnpm")) packageManager = "pnpm";
      else if (field?.startsWith("yarn")) packageManager = "yarn";
      else if (field?.startsWith("npm")) packageManager = "npm";
    } catch {
      /* malformed package.json: treat as none-detected */
    }
  }

  return { name, packageManager, lockfile, scripts, hasPackageJson };
}

export function scaffoldPipeline(d: DetectedProject): string {
  const pm = d.packageManager;
  const blocks: string[] = [];
  let installId: string | null = null;

  if (d.hasPackageJson) {
    const argv = d.lockfile ? (pm === "npm" ? ["npm", "ci"] : [pm, "install", "--frozen-lockfile"]) : [pm, "install"];
    blocks.push(stageBlock("Install", [], `await sh(${JSON.stringify(argv)});`));
    installId = "install";
  }

  const checks: string[] = [];
  for (const script of d.scripts.filter((s) => s !== "build")) {
    const name = capitalize(script);
    blocks.push(stageBlock(name, installId ? [installId] : [], `await sh(${JSON.stringify([pm, "run", script])});`));
    checks.push(name.toLowerCase());
  }

  if (d.scripts.includes("build")) {
    const needs = checks.length > 0 ? checks : installId ? [installId] : [];
    blocks.push(stageBlock("Build", needs, `await sh(${JSON.stringify([pm, "run", "build"])});`));
  }

  if (blocks.length === 0) {
    blocks.push(stageBlock("Hello", [], 'await sh`echo "hello from FlowWright"`;'));
  }

  return (
    `import { pipeline, stage, sh } from "@flowwright/core";\n\n` +
    `export default pipeline({\n  name: ${JSON.stringify(d.name)},\n  stages: [\n${blocks.join("\n")}\n  ],\n});\n`
  );
}

/**
 * Plugin-based variant of {@link scaffoldPipeline}: a pipeline built from
 * `@flowwright/plugin-node`'s `nodeStages`, namespaced with `group()` so it
 * composes cleanly with other shared libraries. Requires `@flowwright/plugin-node`
 * as a dev dependency (see the note `flow init --plugins` prints).
 */
export function scaffoldPluginPipeline(d: DetectedProject): string {
  return (
    `import { pipeline, group } from "@flowwright/core";\n` +
    `import { nodeStages } from "@flowwright/plugin-node";\n\n` +
    `export default pipeline({\n` +
    `  name: ${JSON.stringify(d.name)},\n` +
    `  stages: [...group("ci", nodeStages({ packageManager: ${JSON.stringify(d.packageManager)} }))],\n` +
    `});\n`
  );
}

function stageBlock(name: string, needs: string[], body: string): string {
  const run = `      ${body}`;
  if (needs.length === 0) {
    return `    stage(${JSON.stringify(name)}, async () => {\n${run}\n    }),`;
  }
  return `    stage(${JSON.stringify(name)}, {\n      needs: ${JSON.stringify(needs)},\n      run: async () => {\n  ${run}\n      },\n    }),`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
