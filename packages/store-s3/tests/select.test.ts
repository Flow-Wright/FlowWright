import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileArtifactStore, FileLogStore } from "@flowwright/runtime";
import { ObjectArtifactStore, ObjectLogStore, isS3Selected, openArtifactStore, openLogStore } from "../src/index.js";

// Selector unit tests — no container (the S3 client connects lazily, so building
// an ObjectArtifactStore makes no network call).
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("artifact store selection", () => {
  it("picks S3 only when a non-empty bucket is configured", () => {
    expect(isS3Selected({ s3: { bucket: "b" } })).toBe(true);
    expect(isS3Selected({ s3: { bucket: "  " } })).toBe(false);
    expect(isS3Selected({})).toBe(false);
  });

  it("returns object stores when an S3 bucket is configured", () => {
    const sel = { s3: { bucket: "b", endpoint: "http://localhost:9000", forcePathStyle: true }, filesystemRoot: "/unused" };
    const a = openArtifactStore(sel);
    const l = openLogStore(sel);
    expect(a).toBeInstanceOf(ObjectArtifactStore);
    expect(l).toBeInstanceOf(ObjectLogStore);
    (a as ObjectArtifactStore).destroy();
    (l as ObjectLogStore).destroy();
  });

  it("returns a filesystem log store when no S3 is configured", () => {
    expect(openLogStore({ filesystemRoot: "/x" })).toBeInstanceOf(FileLogStore);
  });

  it("returns a working filesystem store when no S3 is configured", async () => {
    const root = mkdtempSync(join(tmpdir(), "fw-sel-"));
    dirs.push(root);
    const store = openArtifactStore({ filesystemRoot: root });
    expect(store).toBeInstanceOf(FileArtifactStore);
    await store.put("run1", "a.txt", Buffer.from("hi"));
    const opened = await store.open("run1", "a.txt");
    expect(opened?.size).toBe(2);
    // Drain the stream so its fd is opened+closed before afterEach removes the dir.
    const chunks: Buffer[] = [];
    for await (const c of opened!.stream) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("hi");
  });
});
