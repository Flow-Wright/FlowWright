# Getting started

FlowWright turns a typed `pipeline.ts` into a validated execution plan and runs it on
your machine — no server, database, or account required. This page gets you from zero to
a passing run.

## Requirements

- **Node.js 24 or newer** (`node:sqlite` is used unflagged, so 24 is the floor).
- A package manager for your project (npm, pnpm, or yarn). FlowWright detects which one
  you use.
- Optional: **Docker**, only if a stage declares a container image.

## Install

```console
$ npm install -g @flowwright/cli
```

This gives you the local-only `flow` command. You can also run it without a global
install via `npx @flowwright/cli <command>`.

> Pre-release: to run from source instead, see the
> [repository README](https://github.com/Flow-Wright/FlowWright).

## Your first pipeline

From the root of a git repository:

```console
$ flow init      # detect the project and write a starter pipeline.ts
$ flow explain   # see exactly what will run — nothing executes
$ flow run       # execute the pipeline locally
```

`flow init` inspects your package manager and scripts, then writes a `pipeline.ts`
tailored to the repo. It never overwrites an existing pipeline.

## What a pipeline looks like

```ts
// pipeline.ts
import { pipeline, stage, sh, cache, onBranch, hashFiles } from "@flowwright/core";

export default pipeline({
  name: "web-app",
  stages: [
    stage("Install", async () => {
      const key = `deps-${await hashFiles("pnpm-lock.yaml")}`;
      await cache.restore("node_modules", { key });
      await sh`pnpm install --frozen-lockfile`;
    }),
    stage("Lint", {
      needs: ["install"],
      run: async () => void (await sh`pnpm lint`),
    }),
    stage("Test", {
      needs: ["install"],
      run: async () => void (await sh`pnpm test`),
    }),
    stage("Deploy", {
      needs: ["lint", "test"],
      when: onBranch("main"),
      run: async () => void (await sh`pnpm deploy`),
    }),
  ],
});
```

A stage's ID is derived from its name (lowercased), so `needs: ["install"]` refers to the
`Install` stage. `Lint` and `Test` both depend only on `Install`, so with `flow run -j 2`
they run in parallel. `Deploy` waits for both and only runs on the `main` branch.

Your pipeline is real TypeScript: types, functions, npm packages, editor autocomplete,
code review, and unit tests all apply.

## Common next commands

```console
$ flow validate           # check the plan without running it
$ flow run -j 4           # run up to 4 ready stages concurrently
$ flow run --watch        # rerun automatically when files change
$ flow list               # recent local runs
$ flow logs latest        # output from the last run
$ flow doctor             # check the environment is ready
```

See the **[CLI reference](cli.md)** for every command and flag.

## Where to go next

- **[Authoring pipelines](authoring.md)** — the full SDK: conditions, caching,
  artifacts, matrix, parallel, and credentials.
- **[Plugins](plugins.md)** — drop-in stage builders for Node, Python, Docker, and more.
- **[CI integration](ci-integration.md)** — run the same pipeline inside your CI provider.
