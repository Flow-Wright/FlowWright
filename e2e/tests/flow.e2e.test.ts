import { describe, it, expect } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const CLI = resolve(root, "apps", "cli", "dist", "cli.js");

function fixture(name: string): string {
  return join(here, "fixtures", name);
}
function tmp(): string {
  return mkdtempSync(join(tmpdir(), "fw-e2e-"));
}
function flow(args: string[], cwd: string): { code: number; out: string; err: string } {
  // Strip CI provider vars so output is deterministic (pretty reporter) wherever
  // the e2e suite runs — including inside GitHub Actions.
  const env = { ...process.env };
  delete env.GITHUB_ACTIONS;
  delete env.GITLAB_CI;
  delete env.CI;
  delete env.GITHUB_STEP_SUMMARY;
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env });
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

describe("flow CLI (e2e — real binary)", () => {
  it("runs a pipeline, streams output, and records history", () => {
    const cwd = tmp();
    const run = flow(["run", "--no-color", "-f", fixture("ok.pipeline.ts")], cwd);
    expect(run.code).toBe(0);
    expect(run.out).toContain("e2e-ran");
    expect(run.out).toContain("Run succeeded");

    const list = flow(["list", "--no-color"], cwd);
    expect(list.out).toContain("e2e-app");
    expect(list.out).toContain("success");
  });

  it("propagates a non-zero exit code", () => {
    const run = flow(["run", "--no-color", "--no-history", "-f", fixture("fail.pipeline.ts")], tmp());
    expect(run.code).toBe(3);
    expect(run.out).toContain("Run failed");
  });

  it("runs independent stages in parallel with -j", () => {
    const run = flow(["run", "--no-color", "--no-history", "-j", "2", "-f", fixture("parallel.pipeline.ts")], tmp());
    expect(run.code).toBe(0);
    expect(run.out).toContain("Run succeeded");
  });

  it("explains a plan without running it", () => {
    const out = flow(["explain", "--no-color", "-f", fixture("parallel.pipeline.ts")], tmp());
    expect(out.code).toBe(0);
    expect(out.out).toContain("Pipeline: e2e-parallel");
    expect(out.out).toContain("build ← lint, test");
  });

  it("migrates a Jenkinsfile to a suggested pipeline.ts", () => {
    const out = flow(["migrate", "jenkinsfile", fixture("Jenkinsfile"), "--no-color"], tmp());
    expect(out.code).toBe(0);
    expect(out.out).toContain("Migration report");
    expect(out.out).toContain('import { pipeline, stage, sh, onBranch }');
    expect(out.out).toContain('when: onBranch("main")');
    expect(out.out).toContain("concurrency: 2,");
    expect(out.out).toContain('needs: ["lint","test"]');
    expect(out.out).toContain("post: {");
    expect(out.out).toContain('await sh.raw("pnpm install", { env });');
  });

  it("migrate output is a loadable, valid pipeline", () => {
    // Inside the repo tree so the generated `import "@flowwright/core"` resolves.
    const dir = mkdtempSync(join(here, "fw-migrate-"));
    try {
      const out = flow(["migrate", "jenkinsfile", fixture("Jenkinsfile"), "--out", "pipeline.ts", "--no-color"], dir);
      expect(out.code).toBe(0);
      const check = flow(["validate", "--no-color"], dir);
      expect(check.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports a CI wrapper", () => {
    const out = flow(["export", "github-actions"], tmp());
    expect(out.code).toBe(0);
    expect(out.out).toContain("npx @flowwright/cli run");
  });

  it("treats a missing command as a usage error, but `help` as success", () => {
    const bare = flow([], tmp());
    expect(bare.code).toBe(1);
    expect(bare.err).toContain("Usage:");
    expect(bare.out).toBe("");

    const help = flow(["help"], tmp());
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage:");
  });

  it("rejects a flag the command does not read", () => {
    const bad = flow(["list", "--junit", "x.xml", "--no-color"], tmp());
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("--junit is not an option for this command");

    // …while the legal combinations keep working.
    const ok = flow(["run", "--no-color", "-j", "2", "--no-history", "-f", fixture("ok.pipeline.ts")], tmp());
    expect(ok.code).toBe(0);
  });

  it("explain --json emits the execution plan", () => {
    const out = flow(["explain", "--json", "-f", fixture("ok.pipeline.ts")], tmp());
    expect(out.code).toBe(0);
    const plan: { name: string; stages: unknown[] } = JSON.parse(out.out);
    expect(plan.name).toBe("e2e-app");
    expect(plan.stages.length).toBeGreaterThan(0);
  });

  // The distributed server+worker scenario moved out of the CLI: it is exercised
  // by the deployable daemons (apps/server / apps/worker) and their tests
  // (server queue.test.ts, apps/server nest-execution.test.ts). The CLI no longer
  // launches a server or worker, so that end-to-end path is covered there.

  it("cancels gracefully on SIGINT, still writing its reports", async () => {
    const cwd = tmp();
    const junit = join(cwd, "report.xml");
    const env = { ...process.env };
    delete env.GITHUB_ACTIONS;
    delete env.GITLAB_CI;
    delete env.CI;
    delete env.GITHUB_STEP_SUMMARY;

    const child = spawn(
      process.execPath,
      [CLI, "run", "--no-color", "--no-history", "--junit", junit, "-f", fixture("slow.pipeline.ts")],
      { cwd, env },
    );
    let out = "";
    child.stdout.setEncoding("utf8");

    // Interrupt only once the stage is genuinely running, so we are testing
    // cancellation rather than a race against startup.
    const started = new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: string) => {
        out += chunk;
        if (out.includes("slow-started")) resolve();
      });
    });
    const exited = new Promise<number>((resolve) => {
      child.on("exit", (code) => resolve(code ?? -1));
    });

    await started;
    child.kill("SIGINT");
    const code = await exited;

    try {
      expect(code).toBe(130);
      expect(out).toContain("Run cancelled");
      // run.finished still fires on a graceful abort, so the report survives.
      expect(existsSync(junit)).toBe(true);
      expect(readFileSync(junit, "utf8")).toContain("stage cancelled");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});