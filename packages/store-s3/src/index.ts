/**
 * `@flowwright/store-s3` — S3-compatible object storage backends for FlowWright
 *. Currently the `ObjectArtifactStore` (artifacts); a log
 * archive store can follow.
 */
export { ObjectArtifactStore, type ObjectArtifactStoreConfig } from "./object-artifact-store.js";
export { ObjectLogStore, type ObjectLogStoreConfig } from "./object-log-store.js";
export { ObjectCacheStore, type ObjectCacheStoreConfig } from "./object-cache-store.js";
export { openArtifactStore, openLogStore, openCacheStore, isS3Selected, type ArtifactStoreSelection } from "./select.js";
export { buildS3ClientConfig, type S3Connection } from "./client.js";
export { proxyRequestHandler, type ProxyNodeAgents } from "./request-handler.js";
