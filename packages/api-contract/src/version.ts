/**
 * Versioned control-plane contract. The browser, CLI, server, and workers all
 * speak this one shape; bumping the major version is how a breaking wire change
 * is signalled. The server should expose it (e.g. an `X-FlowWright-Api` header or
 * a `/api/version` field) so a client can refuse an incompatible peer.
 */
export const CONTRACT_VERSION = "v1" as const;
export type ContractVersion = typeof CONTRACT_VERSION;
