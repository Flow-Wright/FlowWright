# Authoring pipelines

A pipeline is a TypeScript file that exports a pipeline definition built with the
`@flowwright/core` SDK. This is the developer-facing surface: `pipeline`, `stage`, `sh`,
conditions, caching, artifacts, and the fan-out helpers.

```console
$ npm install @flowwright/core
```

Everything you write is *recorded* into a serializable execution plan before anything
runs — see [Architecture](architecture.md) for why that matters. The practical
consequence: what shows up in `flow explain`, the graph, and CI export is whatever you
express through these SDK primitives.

## `pipeline` and `stage`

```ts
import { pipeline, stage, sh, onBranch } from "@flowwright/core";

export default pipeline({
  name: "web-app",
  stages: [
    stage("Install", async () => {
      await sh`pnpm install --frozen-lockfile`;
    }),
    stage("Test", {
      needs: ["install"],
      run: async () => void (await sh`pnpm test`),
    }),
    stage("Deploy", {
      needs: ["test"],
      when: onBranch("main"),
      run: async () => void (await sh`pnpm deploy`),
    }),
  ],
});
```

A stage takes a name and either a `run` closure directly, or an options object with
`needs`, `when`, `run`, a `container`, and `credentials`.

Stage IDs are derived from the name (lowercased), so `needs: ["install"]` refers to the
`Install` stage. `flow validate` catches missing dependencies, cycles, and duplicate IDs
before any command runs.

## `needs` defines the DAG

Ordering and parallelism come from `needs` edges, **not** array position. Stages with no
unmet dependency run as soon as they're ready; with `flow run -j N`, up to `N` ready
stages run at once. Array order is only the default when `needs` is absent.

## `sh` — safe by default

`sh` records a command into the plan. It is safe by default:

```ts
await sh`pnpm test`;                 // tagged template — interpolations are auto-escaped
await sh`pnpm test ${userInput}`;    // userInput is escaped, not word-split
await sh(["pnpm", "test"]);          // array form — no shell involved at all
```

Raw shell is opt-in when you actually need shell features:

```ts
await sh.raw("cat a.txt | grep foo > out.txt");   // explicit raw shell
```

A plain dynamic string, `sh(cmd)` where `cmd` comes from config, behaves like the raw
form. Prefer the tagged-template or array forms; reach for `sh.raw` only when you mean it.

## Conditions

Prefer declarative conditions — they compile to an explainable plan and show up in
`flow explain`:

```ts
import { onBranch, onTag } from "@flowwright/core";

stage("Deploy", { when: onBranch("main"), run: /* … */ });
stage("Release", { when: onTag("v*"), run: /* … */ });
```

A `(ctx) => boolean` closure also works, but records as a dynamic condition that
`explain` can't fully describe. Use the helpers where you can.

## Caching

Restore before you build, save after. Keys are typically content-hashed from a lockfile:

```ts
import { stage, sh, cache, hashFiles } from "@flowwright/core";

stage("Install", async () => {
  const key = `deps-${await hashFiles("pnpm-lock.yaml")}`;
  await cache.restore("node_modules", { key });
  await sh`pnpm install --frozen-lockfile`;
  await cache.save("node_modules", { key });
});
```

The cache is content-addressed and stored locally under `.flowwright/cache/`. The
[`@flowwright/plugin-cache`](plugins.md) package wraps this restore→run→save dance in a
single call.

## Artifacts

Mark stage outputs to be collected after the stage succeeds:

```ts
import { stage, sh, artifact } from "@flowwright/core";

stage("Build", async () => {
  await sh`pnpm build`;
  await artifact.upload("dist");
});
```

## Fan-out: `matrix`, `parallel`, `group`

```ts
import { matrix, parallel, group } from "@flowwright/core";
```

- **`matrix(name, dimensions)`** — fan a stage out across combinations (e.g. Node
  versions), producing one recorded stage per combination.
- **`parallel(stages, { needs?, join? })`** — mark stages as independent and optionally
  join a downstream stage onto all of them.
- **`group(prefix, stages)`** — namespace stage IDs with a prefix so composed shared
  libraries don't collide.

## Credentials

Stages can declare typed credentials that the runtime binds just-in-time and tears down
after the stage. Supported bindings:

| Type | Binding |
|---|---|
| `secretText` | A string bound to a derived environment variable. |
| `secretFile` | Written to a temp file; the path is exposed in an env var. |
| `usernamePassword` | Bound to `<NAME>_USER` / `<NAME>_PASS` env vars. |
| `sshPrivateKey` | Written to a temp file with `GIT_SSH_COMMAND` wired up for git. |

Secret **values** are never serialized into the execution plan and are redacted in the
event stream. See [Security](../SECURITY.md).

## Public surface at a glance

| Area | Main exports |
|---|---|
| Authoring | `pipeline`, `stage`, `matrix`, `parallel`, `group`, `sh`, `artifact`, `cache`, `hashFiles` |
| Conditions | `onBranch`, `onTag`, `WhenDescriptor` |
| Recording | `buildExecutionPlan`, `compilePipeline` |
| Validation | `validateExecutionPlan` and result/error types |
| Policy | `policy`, `evaluatePolicy`, `Policy` |
| Contracts | `ExecutionPlan`, stage/step types, `ExecEvent`, status types, `IR_VERSION` |

The `@flowwright/core/ir` subpath exposes the execution-plan contract directly.

## Related

- **[Plugins](plugins.md)** — reusable stage builders so you write less of this by hand.
- **[Architecture](architecture.md)** — the recording model behind these primitives.
