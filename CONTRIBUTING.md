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
$ cd FlowWright
$ nvm use
$ corepack enable
$ pnpm install
$ pnpm build
```

This is a pnpm-workspace + Nx monorepo. Packages depend rightward (libs → apps); domain packages never import a framework.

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

## Releasing

Releases are automated with [Changesets](https://github.com/changesets/changesets) — see
`.github/workflows/release.yml`. You never run `changeset version` or `publish` by hand.

1. **Add a changeset** with any user-facing change: `pnpm changeset` → pick the packages and
   the semver bump, write a one-line summary. Commit the generated `.changeset/*.md` with your PR.
2. **Merge to `main`.** The Release workflow batches pending changesets into a **"Version
   Packages" PR** that bumps versions + updates changelogs.
3. **Merge that PR** → the packages publish to npm via **Trusted Publishing (OIDC)** — no
   npm token, provenance is automatic.
