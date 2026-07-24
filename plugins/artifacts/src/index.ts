/**
 * @flowwright/plugin-artifacts — artifact archiving helpers.
 *
 * Thin wrappers over the `@flowwright/core` `artifact.upload` primitive: each
 * path is recorded into the stage's `produces`, so declared outputs show up in
 * `flow explain` and are collected by the executor after the stage succeeds.
 */
import { artifact, stage } from "@flowwright/core";
import type { ArtifactUploadOptions, StageDefinition, StageOptions } from "@flowwright/core";

/** Declare one or more output paths produced by the current stage. */
export async function archiveArtifacts(paths: string | string[], opts?: ArtifactUploadOptions): Promise<void> {
  for (const path of Array.isArray(paths) ? paths : [paths]) {
    await artifact.upload(path, opts);
  }
}

/** Options for {@link archiveStage}: upload options plus the usual stage knobs. */
export interface ArchiveStageOptions extends ArtifactUploadOptions, Omit<StageOptions, "run" | "produces"> {}

/** A ready-made "collect the outputs" stage — typically `needs` the build stage. */
export function archiveStage(name: string, paths: string | string[], opts: ArchiveStageOptions = {}): StageDefinition {
  const { name: artifactName, ifNotFound, ...stageOpts } = opts;
  const uploadOpts: ArtifactUploadOptions = {
    ...(artifactName !== undefined ? { name: artifactName } : {}),
    ...(ifNotFound !== undefined ? { ifNotFound } : {}),
  };
  return stage(name, { ...stageOpts, run: () => archiveArtifacts(paths, uploadOpts) });
}
