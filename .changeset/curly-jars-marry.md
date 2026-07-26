---
"@flowwright/cli": minor
---

Align CLI behavior with its documented surface.

- `flow explain --json` prints the execution plan as JSON (the IR the runtime and workers already consume).
- `flow init` honours `-f/--file` instead of always writing `pipeline.ts`.
- `flow logs --stage <id|name>` matches a stage's display name as well as its id. Previously only the id matched, so `--stage Typecheck` on `stage("Typecheck", { id: "typecheck" })` silently printed nothing.
- A flag a command does not read is now rejected with `flow <cmd>: --<flag> is not an option for this command` rather than silently ignored. `flow list --junit report.xml` no longer pretends to write a report.
- `flow doctor` no longer creates `.flowwright/` as a side effect of checking that it is writable.
- Running `flow` with no command writes its usage to stderr instead of stdout. It still exits 1; `flow help` and `flow --help` still exit 0 on stdout.
- `flow run --watch` now says that watch runs are not recorded to history.
- Help text corrections: `--plugins` is listed in Options, `-j` documents its real default (the pipeline's `concurrency`, else 1), `--all` says it removes all of `.flowwright/` including the stash, and `migrate` shows its optional `jenkinsfile` argument.
