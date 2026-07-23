# Architecture

You don't need this page to use FlowWright — but it explains the one decision that makes
everything else work: **why the same pipeline behaves identically on your laptop, in CI,
and on a remote worker.**

## The model

```text
pipeline.ts ──(recording dry-run)──> Execution Plan (IR) ──> Executor ──> events
```

![FlowWright execution flow: pipeline.ts becomes a validated execution plan, which emits typed events to the console, CI providers, JUnit, and the web UI.](assets/flowwright-execution-plan.svg)

A `pipeline.ts` *defines* stages as opaque async closures. Those closures don't run your
commands directly — they **build** a serializable, versioned execution plan (an
intermediate representation, or IR). A separate executor then **runs the plan**. The
closures never reach the executor.

That one boundary is what makes `flow explain`, the graph, validation, CI export, and
remote/server mode possible: a *plan* can cross a process or network boundary and be
policy-checked; a *closure* cannot.

## How the plan is built

Each stage body runs once in **record mode**. In that pass, `sh()`, `artifact`, and
`cache` are swapped for recorders that capture *intent* without executing anything.
Declarative metadata (`needs`, `produces`, `when`) is merged in. The result is plain,
serializable data.

The practical consequence for you as an author: anything that must appear in `explain`,
the graph, or an export has to be expressed through SDK primitives or declarative fields.
Arbitrary non-SDK code in a closure still runs, but stays invisible to the plan (those
stages are flagged `dynamic`). See [Authoring](authoring.md) for the primitives.

## Why it runs the same everywhere

Because execution is driven by the plan — not by re-running your TypeScript — the same
validated IR can be:

- **explained and validated** before a single command fires (`flow explain`,
  `flow validate`),
- **policy-checked** against required stages, forbidden commands, or allowed container
  images before a remote worker starts,
- **scheduled** over the `needs` dependency graph, in parallel,
- **executed** on the host or in a declared container through one executor interface, and
- **shipped** to a worker in the team [server](server.md) deployment.

The executor is an interface: local shell today; Docker, remote, and Kubernetes are
alternate implementations running the *same* IR.

## Events are the single state seam

Execution emits an ordered stream of typed events. The terminal renderer, JUnit writer,
local history, secret redactor, and the web UI are all **subscribers** — never inline
side effects. Keeping the plan (the definition) separate from the events (the record) is
what lets the same run be re-run, exported, or streamed to a UI. Secrets are redacted in
this stream layer and are never written into the plan.

## In short

- **The plan is the contract.** Definition builds it; execution consumes it.
- **Recording, not running, produces the plan** — so it's inspectable before anything happens.
- **One executor interface** runs that plan anywhere.
- **Typed events** are how everything observes a run.
