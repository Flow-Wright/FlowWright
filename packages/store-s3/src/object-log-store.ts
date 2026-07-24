/**
 * S3-compatible object storage for per-stage logs.
 *
 * Implements the runtime `LogStore` against any S3-compatible service. Keys are
 * `<prefix>/<runId>/<stageId>.log`. The byte-range reads (paging/tail/search) map
 * onto S3 ranged GETs (`Range: bytes=…`), so the server pages a huge log without
 * pulling the whole object. Logs are uploaded after a run finishes (the worker
 * streams to local scratch during execution); see the upload step in `runProject`.
 */
import { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { LogStore } from "@flowwright/runtime";
import type { Readable } from "node:stream";
import { buildS3ClientConfig, type S3Connection } from "./client.js";

export interface ObjectLogStoreConfig extends S3Connection {
  bucket: string;
  /** Key prefix for all logs. Default `logs`. */
  prefix?: string;
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | undefined;
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;
}

async function toBuffer(body: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of body) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

export class ObjectLogStore implements LogStore {
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(cfg: ObjectLogStoreConfig) {
    this.bucket = cfg.bucket;
    this.prefix = (cfg.prefix ?? "logs").replace(/\/+$/, "");
    this.s3 = new S3Client(buildS3ClientConfig(cfg));
  }

  private key(runId: string, stageId: string): string {
    return `${this.prefix}/${runId}/${stageId}.log`;
  }

  async putStage(runId: string, stageId: string, data: Buffer): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.key(runId, stageId), Body: data, ContentLength: data.byteLength }));
  }

  async stageSize(runId: string, stageId: string): Promise<number | null> {
    try {
      const head = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.key(runId, stageId) }));
      return Number(head.ContentLength ?? 0);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async readStageRange(runId: string, stageId: string, start: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(runId, stageId), Range: `bytes=${start}-${start + length - 1}` }));
      return res.Body === undefined ? Buffer.alloc(0) : await toBuffer(res.Body as Readable);
    } catch (err) {
      if (isNotFound(err)) return Buffer.alloc(0);
      throw err;
    }
  }

  async openStage(runId: string, stageId: string): Promise<Readable | null> {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(runId, stageId) }));
      return res.Body === undefined ? null : (res.Body as Readable);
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

  destroy(): void {
    this.s3.destroy();
  }
}
