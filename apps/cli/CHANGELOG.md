# @flowwright/cli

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

- e1ccb42: Align CLI behavior with its documented surface.

  - `flow explain --json` prints the execution plan as JSON (the IR the runtime and workers already consume).
  - `flow init` honours `-f/--file` instead of always writing `pipeline.ts`.
  - `flow logs --stage <id|name>` matches a stage's display name as well as its id. Previously only the id matched, so `--stage Typecheck` on `stage("Typecheck", { id: "typecheck" })` silently printed nothing.
  - A flag a command does not read is now rejected with `flow <cmd>: --<flag> is not an option for this command` rather than silently ignored. `flow list --junit report.xml` no longer pretends to write a report.
  - `flow doctor` no longer creates `.flowwright/` as a side effect of checking that it is writable.
  - Running `flow` with no command writes its usage to stderr instead of stdout. It still exits 1; `flow help` and `flow --help` still exit 0 on stdout.
  - `flow run --watch` now says that watch runs are not recorded to history.
  - Help text corrections: `--plugins` is listed in Options, `-j` documents its real default (the pipeline's `concurrency`, else 1), `--all` says it removes all of `.flowwright/` including the stash, and `migrate` shows its optional `jenkinsfile` argument.

- 6797e7a: Make the CI reporters tell the truth, and let a run be cancelled.

  **Cancellation**

  - **Ctrl-C, or a SIGTERM from a CI runner, now cancels the run gracefully** instead of killing the process outright. The run finishes its reporting, so the JUnit file and the GitHub job summary are written, and `flow` exits 130. A second Ctrl-C gives up immediately. Previously `RunStatus === "cancelled"` was unreachable from the CLI, so a cancelled job produced no report of any kind.

  **Bugs**

  - **`--junit` pointing at a directory that doesn't exist turned a green run red.** The write was unguarded and ran before the history handler, so it failed the whole command and left the run stranded at `running` in `flow list` forever. The parent directory is now created, write failures warn instead of throwing, and history is recorded first.
  - **The GitHub and GitLab reporters ignored `--concurrency`.** Only the terminal renderer buffered, so `-j 2` and above emitted overlapping `::group::` / `section_start` markers — GitHub does not nest log groups, so later stages' output was swallowed. Both reporters now buffer per stage when concurrency is above 1, and stream live at `-j 1`.
  - **Failure annotations could name the wrong command.** `lastDisplay` and the exit code were tracked per run, not per stage, so with concurrent stages an annotation could report a command from an unrelated passing stage. A stage that fails without a failing step now reports `?` rather than a neighbour's exit code.
  - **GitLab sections were never collapsible** — `[collapsed=true]` was not emitted. Section ids are also sanitized to GitLab's allowed character set.
  - **`GITHUB_STEP_SUMMARY=""` silently dropped the summary.** An empty value is now treated as "off", and a genuine write failure warns instead of vanishing.

  **Reporter output**

  - The GitLab reporter gained the `cache.saved`, `stash.saved` and `stash.restored` events it was dropping, plus the failing exit code and the run duration. Both provider reporters now fail to compile if a new event type is added without handling it.
  - Skipped stages are logged on GitHub Actions (`::notice`) instead of being invisible, and the skip reason reaches the job summary.
  - GitHub annotation text escapes `%` correctly, so a command containing a percent sign is no longer mangled.

  **JUnit**

  - The suite `time` is the run's wall clock instead of the sum of stage durations, which over-reported by several times under `-j`.
  - `<failure>` carries the failing command and exit code; `<skipped>` carries the reason. Control characters illegal in XML 1.0 are stripped.

  **Other**

  - `flow export github-actions` now emits `actions/checkout@v7` and `actions/setup-node@v6`.
  - `--junit ""` is rejected with a usage error rather than accepted.

### Patch Changes

- ee5a2b9: Stop the authoring API from lying at plan time.

  - **A stage body that throws now fails the build.** Previously the exception was swallowed: the stage was marked `dynamic: true`, kept whatever steps it had recorded before the throw, and the run reported **success**. A typo in `pipeline.ts` produced a green build that ran half a stage. The error now names the stage — `stage "Build" (build) threw while recording the plan:` — followed by the original stack. `IRStage.dynamic` is retained for plan-contract compatibility but is always `false`, and `flow explain` no longer prints its `(dynamic)` marker.
  - **`flow validate` rejects malformed durations.** `timeout: "10 minutes"` used to throw mid-stage at run time; it is now a `bad_duration` validation error. A unitless duration is also rejected at author time — `timeout: "10"` parses as 10 _milliseconds_, which nobody means — while `parseDuration` stays lenient so already-stored plans keep running. `parseDuration` moved to `@flowwright/core` (still re-exported from `@flowwright/runtime`) so the validator and the runtime share one grammar.
  - **`cache.restore()` returns `Promise<void>`.** It previously returned `{ hit: boolean }` that was a hard-coded `false` — the call runs during recording, before any cache is consulted, so there was never a hit to report. `if (!hit) await sh\`install\``read as "install on a miss" and behaved as "always install". The real signal is the`cache.restored`event.`CacheRestoreResult` is removed.
  - **`artifact.upload(path)` no longer takes options.** `name` and `ifNotFound` were accepted and discarded. `ArtifactUploadOptions` is removed, and `@flowwright/plugin-artifacts`' `archiveArtifacts`/`ArchiveStageOptions` drop the same two keys.

- Updated dependencies [5414086]
- Updated dependencies [ee5a2b9]
  - @flowwright/core@0.2.0
  - @flowwright/runtime@0.2.0

## 0.1.1

### Patch Changes

- 5b060e2: Fix `flow --version` printing `0.0.0`. The version is now read from the package's own `package.json` at runtime, so it stays in sync with releases instead of a hardcoded literal.
