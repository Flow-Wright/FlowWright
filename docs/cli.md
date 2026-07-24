# CLI reference

The `@flowwright/cli` package provides the local-only `flow` command. It loads a typed
`pipeline.ts`, records it into a validated execution plan, runs the dependency graph on
your machine (or in declared containers), and formats one typed event stream for
developers, CI providers, and automation.

`flow` never starts or calls the team server, and it has no project, user, token, or
remote-run commands — it is the local tool. When a team needs shared projects, queues,
and history, that lives in the [server and workers](server.md).

Run `flow help` or `flow --help` for the built-in reference.

## Commands

| Command | What it does |
|---|---|
| `flow init` | Detect the repository and create a starter `pipeline.ts`. |
| `flow validate` | Load and validate the plan without executing it. |
| `flow explain` | Print stages, dependencies, commands, conditions, containers, and outputs. |
| `flow run` | Validate and execute the pipeline. |
| `flow list` | List the 50 most recent local runs. |
| `flow logs [id\|latest]` | Read the recorded output for one run. |
| `flow backup <path>` | Create a consistent snapshot of local run history. |
| `flow clean` | Remove local history and logs while keeping the content cache. |
| `flow clean --all` | Remove the entire local `.flowwright/` directory, including the cache. |
| `flow doctor` | Check Node, pipeline loading, Docker, git context, and local-state access. |
| `flow export <provider>` | Print a thin GitHub Actions, GitLab CI, or Jenkins wrapper. |
| `flow migrate jenkinsfile <path>` | Scan a Jenkinsfile and suggest a typed pipeline plus a migration report. |

## Running pipelines

```console
$ flow run                       # run pipeline.ts sequentially
$ flow run -f ./ci/pipeline.ts   # use a different pipeline file
$ flow run -j 4                  # run up to 4 ready stages concurrently
$ flow run --watch               # run once, then rerun on file changes
$ flow run --no-docker           # run container stages directly on the host
$ flow run --no-history          # don't persist the run or its logs
```

| Option | Effect |
|---|---|
| `-f, --file <path>` | Use another pipeline file; defaults to `pipeline.ts`. |
| `-j, --concurrency <N>` | Execute up to `N` ready stages concurrently; defaults to `1`. |
| `-w, --watch` | Run once, then rerun after project files change. |
| `--no-docker` | Execute container-declared stages directly on the host. |
| `--no-history` | Do not persist the run or its logs. |
| `--no-color` | Disable ANSI color even in an interactive terminal. |

Watch mode disables history and coalesces changes that arrive while a run is still
active; stop it with `Ctrl-C`. When a stage declares a container, `flow` uses Docker if
available and otherwise reports the fallback and runs that stage on the host — use
`flow doctor` to detect the condition before CI starts.

## Output and reporting

Every reporter subscribes to the same typed execution events, so formatting never changes
what the run does.

```console
$ flow run --reporter pretty
$ flow run --reporter github
$ flow run --reporter gitlab
$ flow run --json
$ flow run --junit .flowwright/junit.xml
```

| Reporter | Best for |
|---|---|
| `pretty` | Interactive terminal output with color and stage progress. |
| `ci` | Portable, non-colored CI logs. |
| `github` | GitHub Actions groups, annotations, and job summary. |
| `gitlab` | GitLab sections and collapsible output. |
| `json` | One JSON execution event per line for automation and ingestion. |

The reporter is auto-detected from common CI environment variables; an explicit
`--reporter` wins. `--json` is shorthand for `--reporter json`. JUnit output is additive
and can be written alongside any console reporter. Parallel runs group output so
concurrent stage logs don't interleave.

## Local history and logs

Unless `--no-history` is set, each run records structured state and per-stage logs under
`.flowwright/`:

```text
.flowwright/
  state.db       local run and stage history
  runs/
    <run-id>/
      logs/      stage output
  cache/         content-addressed cache
```

Inspect it without any other service:

```console
$ flow list
$ flow logs latest
$ flow logs <run-id> --stage test
$ flow backup ./backups/flowwright.db
$ flow clean
```

`flow clean` preserves the content cache because rebuilding it can be expensive; use
`flow clean --all` only when the cache should also be discarded.

## Related

- **[CI integration](ci-integration.md)** — `flow export` and `flow migrate` in depth.
- **[Authoring](authoring.md)** — what goes inside `pipeline.ts`.
