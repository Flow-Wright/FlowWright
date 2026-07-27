<p align="center">
  <img src="docs/assets/mascot-beaver-badge.png" alt="FlowWright" width="120" height="120" />
</p>

<h1 align="center">FlowWright</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@flowwright/cli"><img src="https://shieldcn.dev/badge/npm-%40flowwright%2Fcli-cb3837.svg?variant=outline&amp;logo=npm" alt="@flowwright/cli on npm" /></a>
  <a href="https://hub.docker.com/r/flowwrightdev/flowwright"><img src="https://shieldcn.dev/badge/docker-flowwright-2496ed.svg?variant=outline&amp;logo=docker" alt="flowwrightdev/flowwright on Docker Hub" /></a>
  <a href="LICENSE"><img src="https://shieldcn.dev/badge/license-MIT-22c55e.svg?variant=outline&amp;logo=opensourceinitiative" alt="MIT license" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://shieldcn.dev/badge/TypeScript-native-3178c6.svg?variant=branded&amp;logo=typescript" alt="TypeScript native" /></a>
  <a href="https://nodejs.org/"><img src="https://shieldcn.dev/badge/Node.js-24%2B-5fa04e.svg?variant=outline&amp;logo=nodedotjs" alt="Requires Node.js 24 or newer" /></a>
  <a href="https://pnpm.io/"><img src="https://shieldcn.dev/badge/pnpm-9-f69220.svg?variant=secondary&amp;logo=pnpm" alt="Built with pnpm 9" /></a>
  <a href="https://nx.dev/"><img src="https://shieldcn.dev/badge/Nx-monorepo-143055.svg?variant=outline&amp;logo=nx" alt="Nx monorepo" /></a>
</p>

Meet FlowWright — a local-first, TypeScript-native pipeline engine for building, testing,
and shipping. If you've ever wished your CI pipeline were just *code you could run*, that's
the whole idea. Swap sprawling, hard-to-test CI YAML for a typed, reusable
`pipeline.ts` that behaves the same on your laptop, in any CI provider, and on an optional
team server. Write it once; run it wherever you are.

[Website](https://flowwright.dev) · [Documentation](https://docs.flowwright.dev) · [Getting started](https://docs.flowwright.dev/docs/quickstart)

> [!NOTE]
> FlowWright is currently pre-release. The core workflow already works end to end — we're
> being upfront that APIs may still shift before the first stable release.

## Your CI shouldn't be a remote debugging session

You know the loop: edit YAML, push a commit, wait for a runner, squint at a log, repeat. It's
slow, and it gets worse over time — logic gets copy-pasted across repositories, provider
templates drift out of reach of any real test, and the pipeline slowly parts ways with the
code it's meant to ship.

FlowWright pulls that whole loop back onto your machine, where the feedback is instant:

```console
$ flow validate     # catch invalid pipelines immediately
$ flow explain      # inspect exactly what will run
$ flow run -j 2     # execute locally with parallel stages
```

Once it's green on your laptop, the exact same `flow run` works in GitHub Actions, GitLab CI,
Jenkins, or any shell-capable runner. No surprises waiting for you on push.

## A pipeline is just TypeScript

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

That's the point: your pipeline gets the same tools your application code already enjoys —
types, functions, packages, editor autocomplete, code review, and unit tests. Reusable
conventions become normal npm packages you can version and share, instead of copied YAML or
untyped, tightly coupled shared automation.

## Why teams love FlowWright

| | What it means for your team |
|---|---|
| **Local-first** | Build and debug the whole pipeline before you ever push a commit. |
| **TypeScript-native** | A real language, typed APIs, and the editor tooling your team already knows. |
| **CI-independent** | Your pipeline keeps working the same, even when repos or CI providers change. |
| **Reusable by design** | Ship shared stages and company standards as versioned npm packages. |
| **Inspectable** | See — and validate — exactly what will run before a single command fires. |
| **Incrementally adoptable** | Start with just the local CLI; add the team control plane only if you want it. |

## Try it

The `flow` CLI needs **Node.js 24+**. Take it for a spin with no install:

```console
$ npx @flowwright/cli init
$ npx @flowwright/cli run
```

Or install the `flow` command globally:

```console
$ pnpm add -g @flowwright/cli   # or: npm i -g @flowwright/cli
$ flow init
$ flow explain
$ flow run
```

`flow init` sniffs out your package manager and scripts, then writes a starter `pipeline.ts`
tailored to the repository — you're not staring at a blank file.

<details>
<summary>Build from source (for contributors)</summary>

Working on FlowWright itself needs **Node.js 24+** and **pnpm 9**:

```console
$ git clone https://github.com/Flow-Wright/FlowWright.git
$ cd FlowWright
$ corepack enable
$ pnpm install
$ pnpm build
$ node apps/cli/dist/cli.js init
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow.

</details>

## Adopt it at your own pace

There's no big-bang migration here — you never owe the tool anything. Start with the layer
that solves the problem you have *today*, and grow into the rest only if it earns its place.

### 1. Run locally

The `flow` CLI loads `pipeline.ts`, validates its execution plan, schedules its stages, and
keeps a local run history. No server, no database service, no account to set up — just you and
your terminal.

### 2. Use it inside your current CI

Generate a thin wrapper for GitHub Actions, GitLab CI, or Jenkins:

```console
$ flow export github-actions
```

Your CI provider checks out the repository and calls `flow run` — that's it. FlowWright
figures out the environment and formats logs, groups, annotations, summaries, JUnit XML, or
NDJSON to match. The pipeline itself stays blissfully provider-independent.

### 3. Add a shared control plane when the team needs one

When you're ready for it, the optional app suite adds git-backed projects, webhook and cron
triggers, worker queues, run history, live logs, RBAC, audit events, policies, and runtime
configuration. The best part: your existing `pipeline.ts` files don't change one bit.

## What you get

- **Parallel and matrix execution** — schedule independent stages over the dependency DAG
  and fan out jobs across combinations.
- **Content-addressed caching** — restore and save files with keys built from
  `hashFiles(...)`.
- **Local or Docker execution** — run a stage on the host or in a declared container
  through one executor interface.
- **Portable CI reporting** — produce native GitHub Actions and GitLab output, JUnit XML,
  or NDJSON from the same run.
- **Local run history** — inspect previous runs and logs without sending pipeline data to
  a hosted service.
- **Shared libraries** — distribute typed, reusable stage builders through npm packages.
- **Policy as code** — require stages, reject commands, and restrict container images
  before a remote worker starts execution.
- **A migration path from Jenkins** — scan a Jenkinsfile and generate a suggested
  `pipeline.ts` with a migration difficulty report.

## CLI reference

The `@flowwright/cli` package provides the local-only `flow` command.

| Command | What it does |
|---|---|
| `flow init` | Create a starter `pipeline.ts` from the repository's package manager and scripts. |
| `flow run` | Validate and execute the pipeline. Supports parallelism, watch mode, Docker, JSON, and JUnit output. |
| `flow explain` | Show stages, dependencies, commands, and conditions without executing them. |
| `flow validate` | Validate the pipeline against the versioned execution-plan schema. |
| `flow list` | List recent local runs. |
| `flow logs [id\|latest]` | Read output from a previous run. |
| `flow doctor` | Check whether the local or CI environment is ready to run pipelines. |
| `flow export <provider>` | Generate a thin wrapper for GitHub Actions, GitLab CI, or Jenkins. |
| `flow migrate jenkinsfile <path>` | Generate a TypeScript starting point and migration report from a Jenkinsfile. |
| `flow backup <path>` | Back up the local run-history database. |
| `flow clean` | Remove local history and logs; use `--all` to clear the cache too. |

## How it works

Before FlowWright runs a single command, it turns your pipeline definition into a
serializable, versioned execution plan. That plan is the star of the show: it can be
validated, explained, policy-checked, scheduled, cached, or shipped off to a worker. That one
clean boundary is exactly why the same pipeline behaves consistently whether it's on your
laptop or a remote runner.

![FlowWright execution flow: pipeline.ts becomes a validated execution plan, which emits typed events to the console, CI providers, JUnit, and the web UI.](docs/assets/flowwright-execution-plan.svg)

## Optional team server

The app suite has two deployable services:

| Service | Responsibility |
|---|---|
| [`flowwright-server`](apps/server) | API and web UI for projects, users, triggers, queues, run history, policies, and configuration. |
| [`flowwright-worker`](apps/worker) | Standalone worker that claims and executes queued runs. |

Both ship in one image, for `linux/amd64` and `linux/arm64`:

```console
$ docker run -d -p 4317:4317 -v flowwright-data:/data flowwrightdev/flowwright
```

Or from a clone, run the built server directly:

```console
$ node apps/server/dist/main.js
```

Open `http://localhost:4317`. Secure mode is the default: the first boot creates an admin
user and prints a one-time temporary password. Set `FW_AUTH=disabled` only when you
explicitly want an open, no-auth development server.

**Self-service registration** is closed by default. An admin can open it (Security
settings, the config file's `security.registrationMode: open`, or `FW_REGISTRATION_MODE=open`)
to let anyone who can reach the server create their own `member` account with Default-workspace
access — distinct from `FW_AUTH=disabled`, which removes the identity boundary entirely
(every caller becomes an implicit admin). When registration is open, set a correct
trusted-proxy boundary so the per-IP abuse limits are effective. See the
[authentication guide](https://docs.flowwright.dev/docs/self-hosting/authentication).

See the [server operations guide](apps/server/README.md) for deployment, configuration,
authentication, webhooks, metrics, retention, and worker setup.


Run `pnpm dev:worker` separately to test an external worker against the local server.
Use `FW_AUTH=disabled pnpm dev` only when authentication would get in the way of local
development.

## Project status

FlowWright is pre-release, and we're being honest about it — but the working core is already
real and covers authoring, recording, validation, policy checks, parallel scheduling, local
and Docker execution, caching, reporting, persistence, and run inspection. The optional server
brings secure-by-default auth, projects, queues, scheduling, a web UI, runtime configuration,
and standalone workers. Our friendly beaver is still building — come build with us. 🦫
