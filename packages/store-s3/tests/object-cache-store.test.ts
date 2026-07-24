/**
 * ObjectCacheStore against real MinIO. Proves a directory tree (and a
 * single file) round-trip through tar+S3, content-addressed save skips re-upload,
 * and a missing key is a clean miss.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectCacheStore } from "../src/index.js";

const SKIP = process.env.FW_SKIP_S3_TESTS === "1";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "fw-cache-"));
  dirs.push(d);
  return d;
};

describe.skipIf(SKIP)("ObjectCacheStore (real MinIO)", () => {
  let container: StartedTestContainer;
  let store: ObjectCacheStore;
  const creds = { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" };
  const bucket = "flowwright-cache";

  beforeAll(async () => {
    container = await new GenericContainer("minio/minio:latest")
      .withEnvironment({ MINIO_ROOT_USER: creds.accessKeyId, MINIO_ROOT_PASSWORD: creds.secretAccessKey })
      .withCommand(["server", "/data"])
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();
    const cfg = { endpoint: `http://${container.getHost()}:${container.getMappedPort(9000)}`, region: "us-east-1", forcePathStyle: true, credentials: creds };
    const admin = new S3Client(cfg);
    await admin.send(new CreateBucketCommand({ Bucket: bucket }));
    admin.destroy();
    store = new ObjectCacheStore({ bucket, ...cfg });
  });

  afterAll(async () => {
    store?.destroy();
    await container?.stop();
  });

  it("round-trips a directory tree through tar + S3 (miss → save → hit)", async () => {
    const src = tmp();
    mkdirSync(join(src, "nested"), { recursive: true });
    writeFileSync(join(src, "a.txt"), "alpha");
    writeFileSync(join(src, "nested", "b.txt"), "beta");

    const dest = join(tmp(), "restored");
    expect(await store.restore("dep:v1", dest)).toBe(false); // miss
    await store.save("dep:v1", src);
    expect(await store.restore("dep:v1", dest)).toBe(true); // hit
    expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("alpha");
    expect(readFileSync(join(dest, "nested", "b.txt"), "utf8")).toBe("beta");
  });

  it("round-trips a single file", async () => {
    const src = tmp();
    const file = join(src, "one.bin");
    writeFileSync(file, "just-a-file");
    await store.save("file:v1", file);
    const dest = join(tmp(), "out.bin");
    expect(await store.restore("file:v1", dest)).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("just-a-file");
  });

  it("is content-addressed: re-save of an existing key keeps the first content", async () => {
    const src = tmp();
    writeFileSync(join(src, "v.txt"), "first");
    await store.save("ca:v1", src);
    writeFileSync(join(src, "v.txt"), "second"); // change source
    await store.save("ca:v1", src); // no-op (key exists)
    const dest = join(tmp(), "ca");
    await store.restore("ca:v1", dest);
    expect(readFileSync(join(dest, "v.txt"), "utf8")).toBe("first");
  });

  it("save is a no-op for a missing source path", async () => {
    await store.save("missing:v1", join(tmp(), "does-not-exist"));
    expect(await store.restore("missing:v1", join(tmp(), "x"))).toBe(false);
    expect(existsSync(join(tmp(), "x"))).toBe(false);
  });
});
