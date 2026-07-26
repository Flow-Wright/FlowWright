---
"@flowwright/core": minor
"@flowwright/plugin-artifacts": minor
"@flowwright/cli": patch
---

Stop the authoring API from lying at plan time.

- **A stage body that throws now fails the build.** Previously the exception was swallowed: the stage was marked `dynamic: true`, kept whatever steps it had recorded before the throw, and the run reported **success**. A typo in `pipeline.ts` produced a green build that ran half a stage. The error now names the stage — `stage "Build" (build) threw while recording the plan:` — followed by the original stack. `IRStage.dynamic` is retained for plan-contract compatibility but is always `false`, and `flow explain` no longer prints its `(dynamic)` marker.
- **`flow validate` rejects malformed durations.** `timeout: "10 minutes"` used to throw mid-stage at run time; it is now a `bad_duration` validation error. A unitless duration is also rejected at author time — `timeout: "10"` parses as 10 _milliseconds_, which nobody means — while `parseDuration` stays lenient so already-stored plans keep running. `parseDuration` moved to `@flowwright/core` (still re-exported from `@flowwright/runtime`) so the validator and the runtime share one grammar.
- **`cache.restore()` returns `Promise<void>`.** It previously returned `{ hit: boolean }` that was a hard-coded `false` — the call runs during recording, before any cache is consulted, so there was never a hit to report. `if (!hit) await sh\`install\`` read as "install on a miss" and behaved as "always install". The real signal is the `cache.restored` event. `CacheRestoreResult` is removed.
- **`artifact.upload(path)` no longer takes options.** `name` and `ifNotFound` were accepted and discarded. `ArtifactUploadOptions` is removed, and `@flowwright/plugin-artifacts`' `archiveArtifacts`/`ArchiveStageOptions` drop the same two keys.
