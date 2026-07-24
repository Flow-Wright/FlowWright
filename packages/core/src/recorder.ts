/**
 * Internal recording state for the dry-run that builds the IR.
 *
 * During the recording pass, exactly one stage body runs at a time with an
 * "active recorder" set. The SDK primitives (`sh`, `artifact`, `cache`) push
 * their captured intent into it instead of executing. This module is internal —
 * it is not part of the public `@flowwright/core` surface.
 */
import type { IRCacheKey, IRStash, IRWriteStep } from "./ir.js";

/** A recorded step, mirroring {@link IRStep} but without its id. */
export type StepRecord =
  | { shell: false; cmd: string[]; raw: null; cwd: string; env: Record<string, string>; timeout: string | null }
  | { shell: true; cmd: null; raw: string; cwd: string; env: Record<string, string>; timeout: string | null }
  | { shell: false; cmd: null; raw: null; write: IRWriteStep["write"]; cwd: string; env: Record<string, string>; timeout: string | null };

/** Per-stage accumulator filled while a stage body runs in record mode. */
export interface StageRecorder {
  readonly steps: StepRecord[];
  readonly produces: string[];
  readonly cacheKeys: IRCacheKey[];
  readonly stashes: IRStash[];
}

let active: StageRecorder | null = null;

export function setActiveRecorder(recorder: StageRecorder): void {
  active = recorder;
}

export function clearActiveRecorder(): void {
  active = null;
}

/**
 * Return the active recorder, or throw if a primitive was called outside a stage
 * body during the recording pass.
 */
export function requireRecorder(api: string): StageRecorder {
  if (active === null) {
    throw new Error(`${api}() can only be called inside a stage body during the recording pass`);
  }
  return active;
}
