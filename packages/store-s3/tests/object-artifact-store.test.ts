/**
 * ObjectArtifactStore against a real S3-compatible service (MinIO
 * via Testcontainers). Proves an artifact put on one client is openable + sized +
 * streamable, and that delete removes a whole run's objects.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { ObjectArtifactStore } from "../src/index.js";

const SKIP = process.env.FW_SKIP_S3_TESTS === "1";

const drain = async (s: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

describe.skipIf(SKIP)("ObjectArtifactStore (real MinIO)", () => {
  let container: StartedTestContainer;
  let store: ObjectArtifactStore;
  const creds = { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" };
  const bucket = "flowwright-artifacts";

  beforeAll(async () => {
    container = await new GenericContainer("minio/minio:latest")
      .withEnvironment({ MINIO_ROOT_USER: creds.accessKeyId, MINIO_ROOT_PASSWORD: creds.secretAccessKey })
      .withCommand(["server", "/data"])
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();
    const endpoint = `http://${container.getHost()}:${container.getMappedPort(9000)}`;
    const cfg = { endpoint, region: "us-east-1", forcePathStyle: true, credentials: creds };
    // Create the bucket once with a throwaway client.
    const admin = new S3Client(cfg);
    await admin.send(new CreateBucketCommand({ Bucket: bucket }));
    admin.destroy();
    store = new ObjectArtifactStore({ bucket, ...cfg });
  });

  afterAll(async () => {
    store?.destroy();
    await container?.stop();
  });

  it("put → open round-trips bytes + size, streaming from the object", async () => {
    await store.put("run1", "dist/app.js", Buffer.from("console.log(1)"));
    const opened = await store.open("run1", "dist/app.js");
    expect(opened).not.toBeNull();
    expect(opened!.size).toBe(14);
    expect(await drain(opened!.stream)).toBe("console.log(1)");
  });

  it("returns null for a missing artifact", async () => {
    expect(await store.open("run1", "missing.txt")).toBeNull();
    expect(await store.open("nope", "x")).toBeNull();
  });

  it("delete removes every object of a run (and leaves others)", async () => {
    await store.put("run2", "a.txt", Buffer.from("a"));
    await store.put("run2", "nested/b.txt", Buffer.from("b"));
    await store.put("keep", "c.txt", Buffer.from("c"));

    await store.delete("run2");
    expect(await store.open("run2", "a.txt")).toBeNull();
    expect(await store.open("run2", "nested/b.txt")).toBeNull();
    expect(await store.open("keep", "c.txt")).not.toBeNull(); // a different run survives
  });
});
