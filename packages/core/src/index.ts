/**
 * @flowwright/core — public entry point.
 *
 * Re-exports the execution-plan IR contract and the authoring SDK surface:
 * `pipeline`, `stage`, `sh`, `onBranch`/`onTag`, `artifact`, `cache`, matrix,
 * validation, and policy helpers.
 */
export * from "./ir.js";
export * from "./duration.js";
export * from "./events.js";
export * from "./validate.js";
export * from "./policy.js";
export * from "./context.js";
export * from "./when.js";
export * from "./sh.js";
export * from "./effects.js";
export * from "./hash-files.js";
export * from "./pipeline.js";
export * from "./matrix.js";
