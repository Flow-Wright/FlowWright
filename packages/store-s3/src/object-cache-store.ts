/**
 * S3-compatible content-addressed cache. Implements the
 * runtime `CacheStore` so a path cached by a worker on one host is restorable by
 * another, providing a shared remote cache.
 *
 * Each cache key maps to one object `<prefix>/<keyHash>`: a gzipped tar of the
 * cached file/directory (see `tar.ts`). Saves are content-addressed (an existing
 * key is never re-uploaded). The whole object is buffered to (un)tar — a future
 * optimization can stream it for very large caches.
 */
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { packPath, unpackInto, type CacheStore } from "@flowwright/runtime";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { cacheKeyHash } from "./tar.js";
import { buildS3ClientConfig, type S3Connection } from "./client.js";

export interface ObjectCacheStoreConfig extends S3Connection {
  bucket: string;
  /** Key prefix for all cache entries. Default `cache`. */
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

export class ObjectCacheStore implements CacheStore {
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(cfg: ObjectCacheStoreConfig) {
    this.bucket = cfg.bucket;
    this.prefix = (cfg.prefix ?? "cache").replace(/\/+$/, "");
    this.s3 = new S3Client(buildS3ClientConfig(cfg));
  }

  private key(cacheKey: string): string {
    return `${this.prefix}/${cacheKeyHash(cacheKey)}`;
  }

  async restore(key: string, destPath: string): Promise<boolean> {
    let blob: Buffer;
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
      if (res.Body === undefined) return false;
      blob = await toBuffer(res.Body as Readable);
    } catch (err) {
      if (isNotFound(err)) return false; // cache miss
      throw err;
    }
    rmSync(destPath, { recursive: true, force: true });
    mkdirSync(dirname(destPath), { recursive: true });
    unpackInto(blob, destPath);
    return true;
  }

  async save(key: string, srcPath: string): Promise<void> {
    if (!existsSync(srcPath)) return; // nothing to cache
    // Content-addressed: skip if the key already exists.
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.key(key) }));
      return;
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    const blob = packPath(srcPath);
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.key(key), Body: blob, ContentLength: blob.byteLength }));
  }

  destroy(): void {
    this.s3.destroy();
  }
}
