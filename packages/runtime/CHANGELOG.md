# @flowwright/runtime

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

### Patch Changes

- Updated dependencies [5414086]
- Updated dependencies [ee5a2b9]
- Updated dependencies [8410609]
  - @flowwright/core@0.2.0
  - @flowwright/plugin-artifacts@0.2.0
  - @flowwright/plugin-node@0.2.0
  - @flowwright/plugin-python@0.2.0
  - @flowwright/plugin-docker@0.2.0
  - @flowwright/plugin-git@0.1.1
  - @flowwright/plugin-std@0.1.1
  - @flowwright/plugin-cache@0.1.0
