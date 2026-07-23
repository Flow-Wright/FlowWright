# CI integration

FlowWright does not replace your CI runner — it runs *inside* it. Your provider checks
out the repository and calls the same `flow run` you use locally. The pipeline stays
provider-independent; the only per-provider piece is a thin wrapper.

## Export a wrapper

```console
$ flow export github-actions
$ flow export gitlab-ci
$ flow export jenkins
```

Each command prints a minimal wrapper to standard output, including its intended path.
Review it and redirect it into the repository when you're ready:

```console
$ flow export github-actions > .github/workflows/ci.yml
```

The generated wrapper contains **no pipeline logic** — `pipeline.ts` remains the single
source of truth. The wrapper just checks out the repo and runs FlowWright.

## Reporting inside CI

`flow` auto-detects common CI environments and formats its output to match. You can also
set the reporter explicitly:

```console
$ flow run --reporter github    # groups, annotations, job summary
$ flow run --reporter gitlab    # collapsible sections
$ flow run --junit report.xml   # JUnit XML (additive, alongside any reporter)
$ flow run --json               # one NDJSON event per line
```

Because every reporter subscribes to the same typed event stream, changing the reporter
never changes what the run does. See the [CLI reference](cli.md#output-and-reporting) for
the full list.

Use `flow doctor` in an early CI step to confirm the environment (Node version, Docker
availability, git context) before stages start.

## Migrate from Jenkins

```console
$ flow migrate jenkinsfile ./Jenkinsfile
$ flow migrate jenkinsfile ./Jenkinsfile --out pipeline.ts
```

The scanner extracts declarative stages, shell commands, container images, and common
branch/tag conditions. It reports constructs that need manual attention — shared
libraries, credentials, approvals, post blocks, plugin-specific steps — and labels the
migration `easy`, `medium`, or `hard`.

Migration is deliberately best-effort: the generated TypeScript is a reviewable starting
point, not a guarantee of semantic equivalence with arbitrary Groovy. Once migrated, the
[Node](plugins.md#node) and other plugins give you reusable npm shared
libraries.

## Adoption path

You don't have to adopt everything at once:

1. **Local** — run `flow` on your laptop; keep history under `.flowwright/`.
2. **In your CI** — export a wrapper so the same pipeline runs on every push.
3. **Team server** — when you need shared projects, queues, RBAC, and central history,
   add the optional [server and workers](server.md). Your `pipeline.ts` doesn't change.
