/**
 * ObjectLogStore against real MinIO. Proves putStage → size + ranged
 * reads (paging/tail map onto S3 ranged GET) + full stream + per-run delete.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { ObjectLogStore } from "../src/index.js";

const SKIP = process.env.FW_SKIP_S3_TESTS === "1";

const drain = async (s: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

describe.skipIf(SKIP)("ObjectLogStore (real MinIO)", () => {
  let container: StartedTestContainer;
  let store: ObjectLogStore;
  const creds = { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" };
  const bucket = "flowwright-logs";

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
    store = new ObjectLogStore({ bucket, ...cfg });
  });

  afterAll(async () => {
    store?.destroy();
    await container?.stop();
  });

  it("putStage → size + ranged reads + full stream round-trip", async () => {
    await store.putStage("r1", "build", Buffer.from("abcdefghij"));
    expect(await store.stageSize("r1", "build")).toBe(10);
    expect((await store.readStageRange("r1", "build", 2, 4)).toString()).toBe("cdef"); // ranged GET
    expect((await store.readStageRange("r1", "build", 8, 4)).toString()).toBe("ij"); // clamped at object end
    const stream = await store.openStage("r1", "build");
    expect(await drain(stream!)).toBe("abcdefghij");
  });

  it("returns null/empty for a missing stage log", async () => {
    expect(await store.stageSize("r1", "nope")).toBeNull();
    expect((await store.readStageRange("r1", "nope", 0, 10)).length).toBe(0);
    expect(await store.openStage("r1", "nope")).toBeNull();
  });

  it("delete removes every log of a run (leaving others)", async () => {
    await store.putStage("r2", "a", Buffer.from("a"));
    await store.putStage("r2", "b", Buffer.from("b"));
    await store.putStage("keep", "c", Buffer.from("c"));
    await store.delete("r2");
    expect(await store.stageSize("r2", "a")).toBeNull();
    expect(await store.stageSize("r2", "b")).toBeNull();
    expect(await store.stageSize("keep", "c")).toBe(1);
  });
});
