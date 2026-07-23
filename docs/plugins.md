# Plugins & shared libraries

FlowWright distributes reusable automation as **normal npm packages**. A plugin is a
set of typed stage builders that wrap `@flowwright/core` primitives. Because every helper
records through the same primitives, each call shows up in `flow explain`, the graph, and
CI export — nothing happens behind your back.

Install only what you use:

```console
$ npm install @flowwright/plugin-node
```

Plugins declare `@flowwright/core` as a peer dependency, so they share the SDK version
you already have. Wrap a plugin's stages in `group("prefix", …)` to namespace their IDs
when you compose several together.

## The official plugins

| Package | What it gives you |
|---|---|
| [`@flowwright/plugin-std`](#std) | Everyday workspace helpers, typed. |
| [`@flowwright/plugin-git`](#git) | Git chores: checkout, clone, tag, push. |
| [`@flowwright/plugin-cache`](#cache) | The restore→run→save cache dance in one call. |
| [`@flowwright/plugin-artifacts`](#artifacts) | Collect build outputs worth keeping. |
| [`@flowwright/plugin-docker`](#docker) | Docker build/push with login and multi-platform. |
| [`@flowwright/plugin-node`](#node) | The batteries-included Node.js CI lifecycle. |
| [`@flowwright/plugin-python`](#python) | The batteries-included Python CI lifecycle. |

---

### std

The everyday workspace helpers (`cleanWs`, `deleteDir`, `checkout`, …) as real, typed
imports. Thin wrappers over core primitives, recorded into the plan.

```ts
import { stage } from "@flowwright/core";
import { cleanWs, deleteDir, checkout } from "@flowwright/plugin-std";

stage("Checkout", async () => {
  await checkout("git@github.com:acme/app.git", { ref: "main", depth: 1 });
});
```

Key exports: `cleanWs()`, `deleteDir()`, `checkout()`, `gitCheckout()`, `gitClone()`.

### git

Git checkout, clone, tag, push, and a ready-made credentialed checkout stage. Wrappers
over `sh` in array form (no shell), so every command is visible in `flow explain`.

```ts
import { checkout, gitTag, gitPush } from "@flowwright/plugin-git";

stage("Checkout", async () => {
  await checkout("git@github.com:acme/api.git", { ref: "main", depth: 1, submodules: true });
});
stage("Release", async () => {
  await gitTag("v1.2.0", { message: "release v1.2.0", push: true });
});
```

Key exports: `checkout()`, `gitClone()`, `gitCheckout()`, `gitTag()`, `gitPush()`,
`checkoutStage()`.

### cache

Content-hash a lockfile, restore, run the command that produces the files, save —
bundled into one call.

```ts
import { stage, sh } from "@flowwright/core";
import { withCache, cachedStage } from "@flowwright/plugin-cache";

stage("Install", async () => {
  await withCache({ path: "node_modules", keyFiles: "pnpm-lock.yaml" }, async () => {
    await sh`pnpm install --frozen-lockfile`;
  });
});
```

The key is `<prefix>-<hashFiles(keyFiles)>` (prefix defaults to the slugified path).
Key exports: `withCache()`, `cachedStage()`.

### artifacts

Archive the build outputs worth keeping. Thin wrappers over `artifact.upload`: each path lands
in the stage's `produces` and is collected once the stage succeeds.

```ts
import { archiveArtifacts, archiveStage } from "@flowwright/plugin-artifacts";

stage("Build", async () => {
  await sh`pnpm build`;
  await archiveArtifacts(["dist", "coverage/lcov.info"]);
});
```

Key exports: `archiveArtifacts()`, `archiveStage()`.

### docker

Docker build/push stages with registry login, labels, multi-platform builds via
BuildKit/buildx, and digest output wired up.

```ts
import { pipeline, group } from "@flowwright/core";
import { dockerStages } from "@flowwright/plugin-docker";

export default pipeline({
  name: "api",
  stages: [
    ...group("img", dockerStages({
      image: "ghcr.io/acme/api",
      tag: "v1",
      login: { registry: "ghcr.io" },
      platforms: ["linux/amd64", "linux/arm64"],
      push: true,
      digest: true,
    })),
  ],
});
```

Key exports: `dockerStages()`, `dockerBuild()`.

### node

The Node.js CI lifecycle: install → format → lint → typecheck → test (with an optional
Node-version matrix) → audit → build (with artifact) → publish. Sensible defaults get you
running; the optional stages stay off until you enable them.

```ts
import { nodeServicePipeline } from "@flowwright/plugin-node";

export default nodeServicePipeline({ packageManager: "pnpm", artifactPath: "dist" });
```

Compose the individual stages instead with `nodeStages()` inside `group("ci", …)`.

### python

The Python CI lifecycle: install → format → lint (Ruff) → typecheck (mypy) → test
(pytest) → build → publish. Speaks **pip** (default), **uv**, and **poetry**.

```ts
import { pythonServicePipeline } from "@flowwright/plugin-python";

export default pythonServicePipeline({ packageManager: "uv", typecheck: true });
```

Compose with `pythonStages()` inside `group("py", …)`.

## Writing your own

A shared library is just a package that exports functions returning `stage(...)` values
built from `@flowwright/core`. Publish it to npm, version it, and pin it like any other
dependency. See [Authoring](authoring.md) for the primitives to build on.
