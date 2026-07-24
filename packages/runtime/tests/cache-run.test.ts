import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline, stage, sh, cache, buildExecutionPlan, type ExecEvent } from "@flowwright/core";
import { runPlan } from "../src/run.js";
import { LocalShellExecutor } from "../src/executor.js";
import { FileCacheStore } from "../src/cache.js";

let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-cacherun-"));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("runPlan caching (integration)", () => {
  it("misses then hits across two runs sharing a store", async () => {
    const node = process.execPath;
    const plan = await buildExecutionPlan(
      pipeline({
        name: "c",
        stages: [
          stage("Build", async () => {
            await cache.restore("out", { key: "k1" });
            await sh([
              node,
              "-e",
              "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/x.txt','cached!')",
            ]);
            await cache.save("out", { key: "k1" });
          }),
        ],
      }),
    );

    const store = new FileCacheStore(join(work, ".flowwright", "cache"));
    const base = {
      executor: new LocalShellExecutor(),
      cwd: work,
      env: process.env as Record<string, string>,
      cache: store,
    };

    const first: ExecEvent[] = [];
    const r1 = await runPlan(plan, { ...base, emit: (e) => first.push(e) });
    expect(r1.exitCode).toBe(0);
    expect(first.find((e) => e.type === "cache.restored")).toMatchObject({ hit: false });
    expect(first.some((e) => e.type === "cache.saved")).toBe(true);

    await rm(join(work, "out"), { recursive: true, force: true });

    const second: ExecEvent[] = [];
    await runPlan(plan, { ...base, emit: (e) => second.push(e) });
    expect(second.find((e) => e.type === "cache.restored")).toMatchObject({ hit: true });
    expect(await readFile(join(work, "out", "x.txt"), "utf8")).toBe("cached!");
  });
});
