/**
 * Shared S3 client construction for the artifact/log/cache stores. One place
 * that maps FlowWright's S3 settings (incl. the doc-32 proxy-aware
 * `requestHandler`) to an `S3ClientConfig`.
 */
import { type S3ClientConfig } from "@aws-sdk/client-s3";
import type { NodeHttpHandler } from "@smithy/node-http-handler";

export interface S3Connection {
  endpoint?: string;
  region?: string;
  forcePathStyle?: boolean;
  credentials?: { accessKeyId: string; secretAccessKey: string };
  /** Proxy-aware request handler; omitted → the SDK default. */
  requestHandler?: NodeHttpHandler;
}

export function buildS3ClientConfig(cfg: S3Connection): S3ClientConfig {
  return {
    region: cfg.region ?? "us-east-1",
    ...(cfg.endpoint !== undefined ? { endpoint: cfg.endpoint } : {}),
    ...(cfg.forcePathStyle !== undefined ? { forcePathStyle: cfg.forcePathStyle } : {}),
    ...(cfg.credentials !== undefined ? { credentials: cfg.credentials } : {}),
    ...(cfg.requestHandler !== undefined ? { requestHandler: cfg.requestHandler } : {}),
  };
}
