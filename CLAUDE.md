# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository status

This is now an **implemented monorepo** (not just docs). It is a pnpm-workspace +
Nx repo with the SDK, runtime, CLI, NestJS control-plane server, worker, and web
app all in place. The numbered internal design docs referenced below as `docs/internal/NN-…`
remain the source of truth for *why* decisions were made, but they are **not in this
checkout** — they live outside the repo (ask the maintainer for the design-docs folder).
`docs/` here is the public user documentation. The architecture described below is realized
in code — keep the design docs and this file in sync when you change load-bearing behavior.

Toolchain is **Node 24+ (LTS)** — `node:sqlite` is used unflagged, so tests and the
server need Node 24 (use `nvm use` via `.nvmrc`; `engine-strict` enforces it).
pnpm 9 is pinned via `packageManager`. There is **no ESLint setup** — `typecheck`
(tsc) is the static-analysis gate; don't invent a `lint` command.

## What FlowWright is

A **local-first, TypeScript-native pipeline automation engine**. The core idea:
replace `Jenkinsfile`/Groovy and CI YAML with a `pipeline.ts` file plus reusable
automation distributed as npm packages ("shared libraries" — Jenkins shared
libraries reimagined). It ships as a CLI (`flow`), a TypeScript SDK
(`@flowwright/core`), and a local Node.js runtime. It runs locally first, then
unchanged inside any existing CI. Tagline: *"Jenkins-style shared libraries, but
local-first and TypeScript-native."*

## The load-bearing architecture (read before changing design or writing code)

One model spans the whole spec; understanding it requires docs 03, 05, 06, 08
and 14 together. It is the single most important thing to preserve:

```
pipeline.ts ──(recording dry-run)──> Execution Plan (IR) ──> Executor ──> events
```

1. **The IR is the definition→execution boundary.** A `pipeline.ts` defines
   stages as opaque async closures. Those closures *build* a serializable,
   versioned **execution-plan IR**; the executor *runs the IR*. Closures never
   reach the executor. This one decision is what makes `flow explain`, graph,
   validation, CI export, and remote/server mode possible — a plan can cross a
   process/network boundary and be policy-gated; a closure cannot. Full contract:
   `docs/internal/14-execution-plan-ir.md`.

2. **The IR is built by a recording dry-run.** Each stage body runs once in
   "record mode" where `sh()`/`artifact`/`cache` are swapped for recorders that
   capture intent without executing. Declarative stage metadata (`needs`,
   `produces`, `when`) is merged in. Consequence: anything that must appear in
   `explain`/graph/export has to be expressed through SDK primitives or
   declarative fields — arbitrary non-SDK code in a closure runs but stays
   invisible to the plan (stages flagged `dynamic: true`).

3. **A typed event bus is the single state seam.** Execution emits an ordered
   event stream; the console renderer, SQLite writer, `run.json` writer, secret
   redactor, and future UI/server are all *subscribers* — never inline side
   effects. Keeping the plan (IR) separate from the record (events) is what lets
   the same IR be re-run, exported, or shipped to a worker.

4. **`Executor` is an interface from day one.** Local shell now; Docker/remote/
   k8s later are alternate implementations running the *same IR*. `sh()` must not
   hardcode `child_process`.

## Conventions that fall out of the architecture

- **`sh` is safe by default.** The documented forms are the tagged template
  ``sh`pnpm test` `` (auto-escapes interpolations) and the array `sh(["pnpm",
  "test"])` (no shell). Raw shell is opt-in via `sh.raw("…")`, and a plain
  dynamic string `sh(cmd)` (config-supplied command) behaves like the raw form.
  Do **not** write ``sh("pnpm test")`` or ``sh(`${x} test`)`` in examples — those
  are the unsafe patterns the spec moved away from.
- **Conditions are declarative where possible.** Use `onBranch("main")` /
  `onTag("v*")` (compile to explainable IR `when` variants) over `(ctx) =>
  boolean` closures (which record as `{ kind: "dynamic" }`).
- **`needs` defines the DAG.** Ordering and parallel/matrix scheduling come from
  `needs` edges in the IR, not array position (array order is just the default
  when `needs` is absent).
- **Secrets are redacted in the stream layer**, never serialized into the IR.

## Roadmap ordering is intentional

`docs/internal/11-roadmap.md` front-loads the differentiators against the project's own
stated strategic risk ("a generic pipeline runner with no sharp
differentiation"). The order is: Phase 0 IR foundation → 1 lovable/guaranteed-
green activation → 2 caching (the moat) → 3 CI observability → 4 shared libraries
→ later Docker/parallel/UI/plugins/server. Preserve this ordering rationale —
caching and CI observability deliberately come *before* Docker and UI.

## Doc map (where decisions live)

| Topic | Doc |
|---|---|
| Vision, positioning, target user | `01`, `02` |
| Core concepts (pipeline/stage/step/IR/runtime) | `03` |
| Tech stack | `04` |
| System architecture (IR, event bus, executor) | `05` |
| SDK / pipeline API (`pipeline`/`stage`/`sh`/`when` helpers) | `06` |
| Shared libraries model | `07` |
| Runtime & execution (recording pass, process lifecycle, secrets) | `08` |
| CLI design & commands | `09` |
| Local state, logs, artifacts, cache | `10` |
| Roadmap (differentiators-first) | `11` |
| Risks & open questions | `12` |
| Future possibilities | `13` |
| **Execution-plan IR contract (versioned schema)** | `14` |
| Control-plane & UI roadmap | `15` |
| Web-app foundations / remaining improvements | `16`, `17` |
| Web product maturity (settings, auth UX, permissions, admin, open-server hardening) | `18` |
| **Server framework & NestJS migration (host, guards, read-gating, SSE auth)** | `19` |
| Nx monorepo adoption plan | `20` |

## Workspace layout

pnpm workspaces + Nx. Packages depend rightward (libs → apps); domain packages
never import a framework.

- `packages/core` (`@flowwright/core`) — the SDK: `pipeline`/`stage`/`sh`/`when`
  helpers, the execution-plan IR builder, public types.
- `packages/runtime` (`@flowwright/runtime`) — load→record→validate→execute flow,
  the `Executor` interface + local-shell impl, the **async** `RunStore` interface
  + its `node:sqlite` implementation (`openRunStore`).
- `packages/store-postgres` (`@flowwright/store-postgres`) — the PostgreSQL
  `RunStore` (`openPostgresStore`, `FOR UPDATE SKIP LOCKED` claim) + the `openStore`
  backend selector + `LISTEN/NOTIFY` event notifier (SCALE2/3, docs/internal/24b). `runtime` + `pg`.
- `packages/store-s3` (`@flowwright/store-s3`) — S3-compatible `ObjectArtifactStore`
  + `ObjectLogStore` + `ObjectCacheStore` (the runtime `ArtifactStore`/`LogStore`/
  `CacheStore` interfaces against S3/MinIO; the cache tars dir trees into one object)
  + `openArtifactStore`/`openLogStore`/`openCacheStore` selectors, for shared/remote
  artifacts, logs, and build cache (SCALE4). `runtime` + `@aws-sdk/client-s3`.
- `packages/api-contract` (`@flowwright/api-contract`) — zod DTOs + parsers shared
  by server and web (the wire contract; the permission matrix lives here too).
- `packages/server` (`@flowwright/server`) — **framework-independent** service
  layer (auth, ingest, reads, users, sessions, dashboard/SSE, queue/scheduler/GC,
  metrics). No `@nestjs/*` import here.
- `apps/cli` (`@flowwright/cli`, bin `flow`) — local task runner.
- `apps/server` (`@flowwright/server-host`, bin `flowwright-server`) — the NestJS
  host on the Fastify adapter (`createNestHost`); the only place that imports Nest.
- `apps/worker` (`@flowwright/worker-host`, bin `flowwright-worker`) — execution daemon.
- `apps/web` (`@flowwright/web`) — React + Vite + TanStack Query + Zustand + React
  Router SPA; served statically by the server.
- `plugins/{node,python,docker,git,cache,artifacts,std}` — shared-library plugins
  (peerDependency on core; authoring contract in `docs/internal/07`). `e2e` — `flow` binary E2E.

## Stack

- **TypeScript + Node 24+**; `tsx`/esbuild to load `pipeline.ts`; **Vitest** for tests.
- **`node:sqlite`** for run/identity state (no native dep); filesystem for
  logs/artifacts/cache under `.flowwright/`.
- Server: **NestJS 10 on `@nestjs/platform-fastify`**. Global guards run
  RateLimit → Auth → Permission; routes opt in with `@RequirePermission` /
  `@Public`. DI is **always by explicit `@Inject(TOKEN)`** — vitest/esbuild don't
  emit `emitDecoratorMetadata`, so type-based DI fails under test.
- **Auth is secure by default**: every `/api` read needs an authenticated principal;
  the server bootstraps a first admin unless auth is disabled (`FW_AUTH=disabled`, the
  config file's `security.authMode`, or an admin toggling it at runtime — auth mode is
  runtime-editable, the provider reads the effective mode per request).
  Browsers sign in with **username or email + password** → an `HttpOnly` session cookie
  (email is an optional, unique login identifier). Users self-manage their account on the
  profile page (edit name/email, change password, generate a personal API token, delete
  account — last-admin protected) via `PATCH/DELETE /api/profile` + `POST /api/profile/token`.
  Programmatic clients use a bearer token: a per-user API token or a **service account**
  (a `kind: "service"`, password-less, token-only user that can't use the login page).
  `/api/metrics` takes a dedicated `FW_METRICS_TOKEN`. Secrets are redacted in the stream layer.
- **Configuration as code** (docs/internal/21): the server/worker daemons read a YAML/JSON
  config file (`<dataDir>/flowwright.server.yaml` / `flowwright.worker.yaml`, override
  `FW_CONFIG_FILE`) that is **authoritative over env**. Precedence `defaults < env <
  DB-override < file`; the file re-stamps the `meta` keys it declares, so UI edits
  revert on reload. `GET /api/config` reports a per-knob `sources` provenance.
  `SIGHUP` / `POST /api/admin/reload` re-apply operational knobs (incl. runtime-editable
  `authMode`) + declarative projects/users; other infra/security need a restart. Secrets are **never** literals in
  the file — only `{ fromEnv }` / `{ fromFile }` indirections. Schema lives in
  api-contract (`config-file.ts`); loader/reconcile in `packages/server`
  (`config-loader.ts`, `config-reconcile.ts`). Env vars still work unchanged.
- **Nx** for caching/affected/graph; **changesets** for versioning.

## Commands

Run from the repo root (Node 24 — `nvm use` first). Per-package: `pnpm --filter
@flowwright/<pkg> <script>`.

- `pnpm build` — build every package (`pnpm -r build`; tsc, + vite for web).
- `pnpm typecheck` / `pnpm test` — across all packages.
- `pnpm verify:all` — Nx `typecheck,test,build` for everything (the canonical
  "is the repo green"). `pnpm affected:verify` does the same for changed projects.
- `pnpm smoke` — boots the **built** server serving the **built** web and checks
  SPA routing + `/api/me` auth states (`scripts/smoke.mjs`).
- `pnpm gate` — `verify:all && smoke` (the release gate; mirrors CI).
- `pnpm verify` — dogfood: FlowWright runs its own `pipeline.ts` via the built CLI.
- `pnpm graph:check` — assert the Nx project graph matches the expected edges.
- Dev servers: `pnpm dev` (server + web), `pnpm dev:server`, `pnpm dev:web`,
  `pnpm dev:worker`. Dev is **secure by default like prod** — the first boot
  bootstraps an admin and logs a one-time temp password (data persists in
  `.flowwright-dev`, so you log in once). Prefix `FW_AUTH=disabled` to run open.

CLI surface (`flow`): `init | run | validate | explain | logs | list | backup |
clean | doctor | migrate | export` — **all local**. The CLI is the local tool and
has **no** server/control-plane commands (no `flow run --remote`, `flow project`,
or `flow user`), so it depends only on `@flowwright/core` + `@flowwright/runtime`.
Teams, projects, users/tokens, remote runs and the web UI are the deployable **app
suite** (`flowwright-server` / `flowwright-worker` + web UI), which owns them via the
versioned API (`/api/projects`, `/api/admin/users`, `/api/runs`) and the
first-admin auto-bootstrap.

Keep the runtime "boring and inspectable" — the magic lives in reusable libraries
and the IR, not in hidden execution behavior.
