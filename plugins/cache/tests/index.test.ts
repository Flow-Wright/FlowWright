import { describe, it, expect } from "vitest";
import { buildExecutionPlan, validateExecutionPlan, pipeline, stage, hashFiles, type IRStage } from "@flowwright/core";
import { withCache, cachedStage } from "../src/index.js";

async function record(body: () => Promise<void>): Promise<IRStage> {
  const p = await buildExecutionPlan(pipeline({ name: "t", stages: [stage("s", body)] }));
  expect(validateExecutionPlan(p).ok).toBe(true);
  return p.stages[0]!;
}

describe("plugin-cache", () => {
  it("withCache brackets the body with a content-keyed restore/save", async () => {
    const s = await record(() => withCache({ path: "node_modules", keyFiles: "package.json" }, async () => {}));
    const key = `node-modules-${await hashFiles("package.json")}`;
    expect(s.cacheKeys).toEqual([
      { op: "restore", path: "node_modules", key, resolvedKey: null },
      { op: "save", path: "node_modules", key, resolvedKey: null },
    ]);
  });

  it("honors an explicit prefix", async () => {
    const s = await record(() => withCache({ path: ".venv", keyFiles: "package.json", prefix: "py" }, async () => {}));
    expect(s.cacheKeys[0]!.key).toMatch(/^py-[0-9a-f]{16}$/);
  });

  it("cachedStage builds a valid stage with cache ops and stage knobs", async () => {
    const dep = stage("Prep", { id: "prep", run: async () => {} });
    const def = cachedStage("Install", { id: "install", needs: ["prep"], path: "node_modules", keyFiles: "package.json" }, async () => {});
    const p = await buildExecutionPlan(pipeline({ name: "t", stages: [dep, def] }));
    expect(validateExecutionPlan(p).ok).toBe(true);
    const s = p.stages[1]!;
    expect(s.id).toBe("install");
    expect(s.needs).toEqual(["prep"]);
    expect(s.cacheKeys.map((c) => c.op)).toEqual(["restore", "save"]);
  });
});
