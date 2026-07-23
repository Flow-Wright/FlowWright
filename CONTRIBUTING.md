# Contributing to FlowWright

Thanks for your interest in FlowWright. This guide covers local setup and how to get a
change ready to merge. For how the product works, start with the [documentation](docs/).

## Prerequisites

- **Node.js 24 or newer.** FlowWright uses `node:sqlite` unflagged, so 24 is the floor.
  The version is pinned in `.nvmrc` — run `nvm use` (and `engine-strict` enforces it).
- **pnpm 9**, pinned via `packageManager`. Run `corepack enable` to get it.

## Setup

```console
$ git clone https://github.com/Flow-Wright/FlowWright.git
$ cd flowwright
$ nvm use
$ corepack enable
$ pnpm install
$ pnpm build
```

This is a pnpm-workspace + Nx monorepo. Packages depend rightward (libs → apps); domain
packages never import a framework. See the [workspace layout in CLAUDE.md](CLAUDE.md) for
the package map.

## Verifying a change

There is **no ESLint setup** — `typecheck` (tsc) is the static-analysis gate. Don't add a
`lint` command.

```console
$ pnpm typecheck        # tsc across all packages
$ pnpm test             # Vitest across all packages
$ pnpm verify:all       # the canonical "is the repo green" (typecheck + test + build)
$ pnpm affected:verify  # the same, but only for changed projects
$ pnpm gate             # verify:all + smoke — the release gate, mirrors CI
```

Run `pnpm gate` before opening a PR. For a quick loop while working, `pnpm affected:verify`
is faster.

## Documentation

User-facing documentation lives under [`docs/`](docs/). Keep it in sync when you change
load-bearing behavior — if a change alters how something works, update the relevant page
in the same PR.

## Commits & PRs

- Keep changes scoped and describe the behavior change, not just the files touched.
- Make sure `pnpm gate` is green.
- FlowWright is pre-release; APIs may still shift. Flag any breaking change clearly.
