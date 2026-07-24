import { describe, it, expect, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectArtifacts } from "../src/artifacts.js";
import { FileArtifactStore } from "../src/artifact-store.js";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "fw-art-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

describe("collectArtifacts", () => {
  it("collects a file and flattens a directory into per-file artifacts with integrity", async () => {
    const cwd = tmp();
    const dest = tmp();
    writeFileSync(join(cwd, "report.xml"), "<tests/>");
    mkdirSync(join(cwd, "dist"));
    writeFileSync(join(cwd, "dist", "app.js"), "console.log(1)");
    writeFileSync(join(cwd, "dist", "index.html"), "<html>");

    const collected = await collectArtifacts({
      store: new FileArtifactStore(dest),
      runId: "r1",
      cwd,
      stages: [{ id: "build", produces: ["report.xml", "dist"] }],
    });

    const names = collected.map((a) => a.name).sort();
    expect(names).toEqual(["dist/app.js", "dist/index.html", "report.xml"]);
    const report = collected.find((a) => a.name === "report.xml")!;
    expect(report).toMatchObject({ stageId: "build", sizeBytes: 8, sha256: sha("<tests/>") });
    // bytes landed in the store's per-run artifacts layout, preserving structure
    expect(readFileSync(join(dest, "r1", "artifacts", "dist", "app.js"), "utf8")).toBe("console.log(1)");
  });

  it("skips missing paths and never escapes the workspace", async () => {
    const cwd = tmp();
    const dest = tmp();
    writeFileSync(join(cwd, "exists.txt"), "ok");
    const collected = await collectArtifacts({
      store: new FileArtifactStore(dest),
      runId: "r1",
      cwd,
      stages: [{ id: "s", produces: ["exists.txt", "missing", "../../etc/passwd"] }],
    });
    expect(collected.map((a) => a.name)).toEqual(["exists.txt"]);
  });

  it("dedupes a path produced by more than one stage", async () => {
    const cwd = tmp();
    const dest = tmp();
    writeFileSync(join(cwd, "out.txt"), "x");
    const collected = await collectArtifacts({
      store: new FileArtifactStore(dest),
      runId: "r1",
      cwd,
      stages: [{ id: "a", produces: ["out.txt"] }, { id: "b", produces: ["out.txt"] }],
    });
    expect(collected).toHaveLength(1);
    expect(collected[0]!.stageId).toBe("a");
  });
});
