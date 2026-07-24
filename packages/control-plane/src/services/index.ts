/**
 * Application services — the control-plane use cases, free of any HTTP/transport
 * knowledge. Nest controllers parse the request, authenticate/authorize, then
 * call these; a service returns a typed value or a {@link ServiceError} that the
 * controller maps to a status code.
 *
 * This is the service seam consumed by transport hosts and covered by package
 * tests.
 *
 * Barrel: re-exports the split-out modules below so `./services.js` importers
 * keep working unchanged.
 */
export * from "./kernel.js";
export * from "./queries.js";
export * from "./commands.js";
export * from "./credentials.js";
export * from "./internals.js";
