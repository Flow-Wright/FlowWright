import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { tarHeader } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

/** Parse a (uncompressed) ustar buffer into name/content entries. */
function readTar(buf: Buffer): Array<{ name: string; content: string }> {
  const out: Array<{ name: string; content: string }> = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    const name = header.subarray(0, 100).toString("ascii").replace(/\0.*/s, "");
    if (name === "") break; // terminator blocks
    const prefix = header.subarray(345, 500).toString("ascii").replace(/\0.*/s, "");
    const size = parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*/s, "").trim() || "0", 8);
    off += 512;
    out.push({ name: prefix ? `${prefix}/${name}` : name, content: buf.subarray(off, off + size).toString("utf8") });
    off += Math.ceil(size / 512) * 512;
  }
  return out;
}

describe("tarHeader", () => {
  it("writes a valid ustar header with a correct checksum", () => {
    const h = tarHeader("dist/app.js", 14, 0);
    expect(h.length).toBe(512);
    expect(h.subarray(0, 11).toString("ascii")).toBe("dist/app.js");
    expect(h.subarray(257, 263).toString("ascii")).toBe("ustar\0");
    expect(parseInt(h.subarray(124, 136).toString("ascii").replace(/\0.*/s, "").trim(), 8)).toBe(14);
    // recompute checksum with the field blanked → must match the stored value
    const stored = parseInt(h.subarray(148, 154).toString("ascii"), 8);
    const copy = Buffer.from(h);
    copy.write("        ", 148, 8, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += copy[i]!;
    expect(sum).toBe(stored);
  });
});

describe("artifact archive download", () => {
  let dir: string;
  let store: RunStore;
  let srv: TestServer | undefined;
  let base: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-archive-"));
    store = await openRunStore(join(dir, "state.db"));
    store.startRun({ id: "r1", pipeline: "p", startedAt: 1 });
    store.finishRun("r1", { status: "success", exitCode: 0, finishedAt: 2, durationMs: 1 });
    const art = join(dir, "runs", "r1", "artifacts");
    await mkdir(join(art, "dist"), { recursive: true });
    await writeFile(join(art, "dist", "app.js"), "console.log(1)");
    await writeFile(join(art, "dist", "index.html"), "<html>");
    await writeFile(join(art, "report.xml"), "<tests/>");
    for (const [name, bytes] of [["dist/app.js", 14], ["dist/index.html", 6], ["report.xml", 8]] as const) {
      store.addArtifact({ runId: "r1", stageId: "build", name, sizeBytes: bytes, sha256: "h", createdAt: 1 });
    }
    srv = await startTestServer({ store, logsRoot: join(dir, "runs") });
    base = srv.base;
  });
  afterEach(async () => {
    if (srv) await srv.close();
    srv = undefined;
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("bundles all artifacts into a downloadable tar.gz", async () => {
    const res = await fetch(`${base}/api/runs/r1/artifacts.tgz`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/gzip");
    expect(res.headers.get("content-disposition")).toContain('filename="r1-artifacts.tar.gz"');
    const entries = readTar(gunzipSync(Buffer.from(await res.arrayBuffer())));
    expect(entries.map((e) => e.name).sort()).toEqual(["dist/app.js", "dist/index.html", "report.xml"]);
    expect(entries.find((e) => e.name === "dist/app.js")!.content).toBe("console.log(1)");
  });

  it("filters to a directory prefix", async () => {
    const res = await fetch(`${base}/api/runs/r1/artifacts.tgz?prefix=dist/`);
    const entries = readTar(gunzipSync(Buffer.from(await res.arrayBuffer())));
    expect(entries.map((e) => e.name).sort()).toEqual(["dist/app.js", "dist/index.html"]);
  });

  it("404s when there are no matching artifacts", async () => {
    expect((await fetch(`${base}/api/runs/r1/artifacts.tgz?prefix=nope/`)).status).toBe(404);
  });
});
