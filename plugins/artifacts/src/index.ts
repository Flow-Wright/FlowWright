/**
 * @flowwright/plugin-artifacts — artifact archiving helpers.
 *
 * Thin wrappers over the `@flowwright/core` `artifact.upload` primitive: each
 * path is recorded into the stage's `produces`, so declared outputs show up in
 * `flow explain` and are collected by the executor after the stage succeeds.
 */
import { artifact, stage } from "@flowwright/core";
import type { StageDefinition, StageOptions } from "@flowwright/core";

/** Declare one or more output paths produced by the current stage. */
export async function archiveArtifacts(paths: string | string[]): Promise<void> {
  for (const path of Array.isArray(paths) ? paths : [paths]) {
    await artifact.upload(path);
  }
}

/** Options for {@link archiveStage}: the usual stage knobs, minus the two this
 *  helper owns — `run` is the archive itself and `produces` is recorded by it. */
export type ArchiveStageOptions = Omit<StageOptions, "run" | "produces">;

/** A ready-made "collect the outputs" stage — typically `needs` the build stage. */
export function archiveStage(name: string, paths: string | string[], opts: ArchiveStageOptions = {}): StageDefinition {
  return stage(name, { ...opts, run: () => archiveArtifacts(paths) });
}
