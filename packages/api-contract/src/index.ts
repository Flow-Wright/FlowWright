/**
 * @flowwright/api-contract — the versioned control-plane contract.
 *
 * One source of truth for the HTTP/SSE wire shapes (requests, responses,
 * errors, and stored events) shared by the server, CLI, web app, and workers.
 * Framework-independent on purpose: no HTTP, no DB, no runtime imports.
 */
export * from "./version.js";
export * from "./protocol.js";
export * from "./errors.js";
export * from "./dtos.js";
export * from "./requests.js";
export * from "./outbound-proxy-validate.js";
export * from "./config-file.js";
export * from "./responses.js";
export * from "./locales.js";
