# @flowwright/core

## 0.2.0

### Minor Changes

- 5414086: Close the gaps between the event/plan contracts and what actually consumes them.

  - **`step.output` events now carry `at`.** It was the only one of the twelve
    `ExecEvent` variants without a timestamp, which forced the durable event log to
    stamp its own clock. Additive to the `--reporter json` NDJSON stream.
  - **The `pretty` and `ci` reporters now show stash and unstash.** Both renderers
    handled ten of the twelve event variants and silently dropped `stash.saved` and
    `stash.restored`, so a stage that stashed produced no output at all — while the
    `github` and `gitlab` reporters showed it. Both switches, and the run-history
    subscriber, now fail to compile if a new event variant goes unhandled.
  - **`flow explain` validates the plan and exits 1 if it is invalid.** It used to
    render whatever loaded: on a cyclic plan it printed a confident execution order
    the runtime would never produce, and `--json` piped unchecked IR downstream.
    `run`, `validate` and `doctor` already validated.
  - **`flow explain` shows cache operations and `continueOnError`.** It listed
    stashes but not the caching beside them, and never revealed that a stage's
    failure would not fail the run.
  - **`NO_COLOR=""` no longer disables color.** Per the spec, an empty value counts
    as unset.

- ee5a2b9: Stop the authoring API from lying at plan time.

  - **A stage body that throws now fails the build.** Previously the exception was swallowed: the stage was marked `dynamic: true`, kept whatever steps it had recorded before the throw, and the run reported **success**. A typo in `pipeline.ts` produced a green build that ran half a stage. The error now names the stage — `stage "Build" (build) threw while recording the plan:` — followed by the original stack. `IRStage.dynamic` is retained for plan-contract compatibility but is always `false`, and `flow explain` no longer prints its `(dynamic)` marker.
  - **`flow validate` rejects malformed durations.** `timeout: "10 minutes"` used to throw mid-stage at run time; it is now a `bad_duration` validation error. A unitless duration is also rejected at author time — `timeout: "10"` parses as 10 _milliseconds_, which nobody means — while `parseDuration` stays lenient so already-stored plans keep running. `parseDuration` moved to `@flowwright/core` (still re-exported from `@flowwright/runtime`) so the validator and the runtime share one grammar.
  - **`cache.restore()` returns `Promise<void>`.** It previously returned `{ hit: boolean }` that was a hard-coded `false` — the call runs during recording, before any cache is consulted, so there was never a hit to report. `if (!hit) await sh\`install\``read as "install on a miss" and behaved as "always install". The real signal is the`cache.restored`event.`CacheRestoreResult` is removed.
  - **`artifact.upload(path)` no longer takes options.** `name` and `ifNotFound` were accepted and discarded. `ArtifactUploadOptions` is removed, and `@flowwright/plugin-artifacts`' `archiveArtifacts`/`ArchiveStageOptions` drop the same two keys.
