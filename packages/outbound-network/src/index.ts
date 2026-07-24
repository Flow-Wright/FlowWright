/**
 * @flowwright/outbound-network — the shared outbound transport for
 * FlowWright-owned egress. Policy-free: it takes an already-resolved
 * proxy config and produces the effective fetch / SDK agents / Git env. The
 * decision of *what* the effective config is (DB row, file, worker override,
 * decryption) lives in the control plane.
 */
export * from "./context.js";
export { matchesNoProxy } from "./no-proxy-match.js";
