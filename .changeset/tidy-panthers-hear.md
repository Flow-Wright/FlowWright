---
"@flowwright/cli": minor
---

Make the CI reporters tell the truth, and let a run be cancelled.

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
