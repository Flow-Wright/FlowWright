/**
 * Declarative `when` helpers. They compile to the explainable variants of
 * {@link WhenDescriptor} so `flow explain` can statically show which stages a run
 * will skip — preferred over a `(ctx) => boolean` closure, which records as
 * `{ kind: "dynamic" }`.
 */
import type { WhenDescriptor } from "./ir.js";

/** Run the stage only on the given branch. */
export function onBranch(equals: string): WhenDescriptor {
  return { kind: "branch", equals };
}

/** Run the stage only on tags matching the given glob. */
export function onTag(matches: string): WhenDescriptor {
  return { kind: "tag", matches };
}
