<p align="center">
  <img src="../../docs/assets/mascot-beaver-badge.png" alt="FlowWright" width="120" height="120" />
</p>

# @flowwright/plugin-node

The batteries-included Node.js CI lifecycle, ready to drop in — typed, composable stage
builders that take you from install → format → lint → typecheck → test (with an optional
Node-version matrix) → audit → build (with artifact) → publish. It's a reusable shared
library that's a normal npm package you can read, test, and pin. Sensible
defaults get you running today; the optional stages (format/typecheck/audit/publish) stay off
until you want them.

## Whole pipeline

```ts
import { nodeServicePipeline } from "@flowwright/plugin-node";

export default nodeServicePipeline({
  packageManager: "pnpm",
  artifactPath: "dist",
});
```

## Compose into your own

Wrap the stages in `group("ci", …)` to namespace their ids so they don't collide
with other shared libraries you compose:

```ts
import { pipeline, group } from "@flowwright/core";
import { nodeStages } from "@flowwright/plugin-node";

export default pipeline({
  name: "payments-api",
  stages: [
    ...group("ci", nodeStages({
      nodeVersions: ["20", "22"], // test matrix — one container per version, run in parallel
      typecheck: true,
      format: true,
      audit: true,
      artifactPath: "dist",
      publish: { provenance: true, access: "public" },
    })),
  ],
});
```

## Options

| Option | Default | Notes |
|---|---|---|
| `packageManager` | `"pnpm"` | `npm` → `npm ci`; `pnpm`/`yarn` → `--frozen-lockfile` |
| `cache` | `true` | Caches `node_modules` keyed by the lockfile hash |
| `install` | `true` | `false` to skip, or a string for a custom command |
| `format` | `false` | runs the `format` npm script (e.g. a Prettier check) |
| `lint` | `true` | runs the `lint` npm script |
| `typecheck` | `false` | runs the `typecheck` npm script |
| `test` | `true` | runs the `test` npm script. For coverage: `test: "vitest run --coverage"` |
| `audit` | `false` | runs `<pm> audit`; gates build/publish. String tunes it (`"npm audit --audit-level=high"`) |
| `build` | `true` | runs the `build` npm script |
| `artifactPath` | — | uploaded as an artifact after a successful build |
| `nodeVersion` | — | pins **every** stage to `container: "node:<v>"` for a reproducible toolchain |
| `nodeVersions` | — | fans just the **test** stage across versions, one container each, run in parallel |
| `publish` | — | adds a Publish stage (`npm publish`) after build; `true` or `{ provenance?, access?, credential? }` |

Every stage toggle accepts `true` (default command), `false` (skip), or a string
(a custom shell command). Stages carry explicit ids and are wired with `needs`:
checks depend on `install`, `build` depends on the checks, and `publish` depends
on `build`.

### Publish auth

The Publish stage binds a credential (default id `npm-token`) as `NPM_TOKEN`.
Auth follows the usual CI convention: a repo `.npmrc` containing
`//registry.npmjs.org/:_authToken=${NPM_TOKEN}`. Credentials are resolved by the
server/worker — the local `flow run` does not inject them.

## Combinations that are rejected

An option this configuration cannot honor throws at plan time rather than silently doing nothing. Only an explicitly passed value counts — a default the config can't use is just narrowed.

| Passed | Why it throws |
| --- | --- |
| `artifactPath` with `build: false` | nothing would be produced |
| `cache: true` with `install: false` | there is nothing to cache |
| `name` to `nodeStages()` | only `nodeServicePipeline()` uses it |

`nodeStages({ install: false })` is fine — `cache` defaults to `true`, so that pairing is not a contradiction.

Note that `publish` runs `npm publish` regardless of `packageManager`.
