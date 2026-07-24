/**
 * S3-compatible object storage backend for artifacts.
 *
 * Implements the runtime `ArtifactStore` interface against any S3-compatible
 * service (AWS S3, MinIO, R2, …) so a worker on one host can `put` outputs that a
 * server on another host can `open` — removing the shared filesystem as the
 * scaling boundary. Keys are `<prefix>/<runId>/<name>`; downloads stream straight
 * from the object (no full-load-into-memory).
 */
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { ArtifactStore } from "@flowwright/runtime";
import type { Readable } from "node:stream";
import { buildS3ClientConfig, type S3Connection } from "./client.js";

export interface ObjectArtifactStoreConfig extends S3Connection {
  /** The bucket artifacts live in (must already exist). */
  bucket: string;
  /** Key prefix for all artifacts. Default `artifacts`. */
  prefix?: string;
}

/** True for the S3 "object not found" responses (`NoSuchKey`, 404). */
function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | undefined;
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;
}

export class ObjectArtifactStore implements ArtifactStore {
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(cfg: ObjectArtifactStoreConfig) {
    this.bucket = cfg.bucket;
    this.prefix = (cfg.prefix ?? "artifacts").replace(/\/+$/, "");
    this.s3 = new S3Client(buildS3ClientConfig(cfg));
  }

  private key(runId: string, name: string): string {
    return `${this.prefix}/${runId}/${name}`;
  }

  async put(runId: string, name: string, data: Buffer): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.key(runId, name), Body: data, ContentLength: data.byteLength }));
  }

  async open(runId: string, name: string): Promise<{ stream: Readable; size: number } | null> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(runId, name) }));
      if (res.Body === undefined) return null;
      return { stream: res.Body as Readable, size: Number(res.ContentLength ?? 0) };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async delete(runId: string): Promise<void> {
    const prefix = `${this.prefix}/${runId}/`;
    let token: string | undefined;
    do {
      const listed = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ...(token !== undefined ? { ContinuationToken: token } : {}) }));
      const keys = (listed.Contents ?? []).map((o) => o.Key).filter((k): k is string => typeof k === "string");
      if (keys.length > 0) {
        await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
      }
      token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (token !== undefined);
  }

  /** Release the underlying S3 client's sockets. */
  destroy(): void {
    this.s3.destroy();
  }
}
