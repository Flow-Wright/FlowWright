/**
 * Artifact-store selection. One entry point the daemons call to
 * open the right backend: an S3-compatible {@link ObjectArtifactStore} when an
 * S3 bucket is configured, else the local {@link FileArtifactStore}. Lives here
 * because it's the one place that depends on both backends.
 */
import { FileArtifactStore, FileCacheStore, FileLogStore, type ArtifactStore, type CacheStore, type LogStore } from "@flowwright/runtime";
import type { NodeHttpHandler } from "@smithy/node-http-handler";
import { ObjectArtifactStore } from "./object-artifact-store.js";
import { ObjectLogStore } from "./object-log-store.js";
import { ObjectCacheStore } from "./object-cache-store.js";

export interface ArtifactStoreSelection {
  /** S3 settings; when present, use the object store. Credentials, if omitted,
   * fall back to the AWS default chain (env / profile / IAM role). */
  s3?: {
    bucket: string;
    endpoint?: string | undefined;
    region?: string | undefined;
    forcePathStyle?: boolean | undefined;
    prefix?: string | undefined;
    credentials?: { accessKeyId: string; secretAccessKey: string } | undefined;
    /** Proxy-aware request handler; omitted → the SDK default. */
    requestHandler?: NodeHttpHandler | undefined;
  };
  /** Filesystem root used when there is no S3 config (the logs/runs root). */
  filesystemRoot: string;
}

/** True when the selection resolves to S3 (a bucket is configured). */
export function isS3Selected(sel: Pick<ArtifactStoreSelection, "s3">): boolean {
  return sel.s3 !== undefined && sel.s3.bucket.trim() !== "";
}

export function openArtifactStore(sel: ArtifactStoreSelection): ArtifactStore {
  if (sel.s3 !== undefined && sel.s3.bucket.trim() !== "") {
    const s3 = sel.s3;
    return new ObjectArtifactStore({
      bucket: s3.bucket,
      ...(s3.endpoint !== undefined ? { endpoint: s3.endpoint } : {}),
      ...(s3.region !== undefined ? { region: s3.region } : {}),
      ...(s3.forcePathStyle !== undefined ? { forcePathStyle: s3.forcePathStyle } : {}),
      ...(s3.prefix !== undefined ? { prefix: s3.prefix } : {}),
      ...(s3.credentials !== undefined ? { credentials: s3.credentials } : {}),
    });
  }
  return new FileArtifactStore(sel.filesystemRoot);
}

/** Open the configured {@link LogStore}: an S3 object store (logs under a `logs/`
 * key prefix, alongside artifacts in the same bucket) when S3 is selected, else
 * the filesystem layout. */
export function openLogStore(sel: ArtifactStoreSelection): LogStore {
  if (sel.s3 !== undefined && sel.s3.bucket.trim() !== "") {
    const s3 = sel.s3;
    return new ObjectLogStore({
      bucket: s3.bucket,
      prefix: "logs",
      ...(s3.endpoint !== undefined ? { endpoint: s3.endpoint } : {}),
      ...(s3.region !== undefined ? { region: s3.region } : {}),
      ...(s3.forcePathStyle !== undefined ? { forcePathStyle: s3.forcePathStyle } : {}),
      ...(s3.credentials !== undefined ? { credentials: s3.credentials } : {}),
      ...(s3.requestHandler !== undefined ? { requestHandler: s3.requestHandler } : {}),
    });
  }
  return new FileLogStore(sel.filesystemRoot);
}

/** Open the configured {@link CacheStore}: an S3 object store (one gzipped-tar
 * object per cache key, under a `cache/` prefix) when S3 is selected — a shared
 * remote cache across hosts — else the filesystem cache at `filesystemRoot`. */
export function openCacheStore(sel: ArtifactStoreSelection): CacheStore {
  if (sel.s3 !== undefined && sel.s3.bucket.trim() !== "") {
    const s3 = sel.s3;
    return new ObjectCacheStore({
      bucket: s3.bucket,
      prefix: "cache",
      ...(s3.endpoint !== undefined ? { endpoint: s3.endpoint } : {}),
      ...(s3.region !== undefined ? { region: s3.region } : {}),
      ...(s3.forcePathStyle !== undefined ? { forcePathStyle: s3.forcePathStyle } : {}),
      ...(s3.credentials !== undefined ? { credentials: s3.credentials } : {}),
      ...(s3.requestHandler !== undefined ? { requestHandler: s3.requestHandler } : {}),
    });
  }
  return new FileCacheStore(sel.filesystemRoot);
}
