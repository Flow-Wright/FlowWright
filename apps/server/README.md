<p align="center">
  <img src="../../docs/assets/mascot-beaver-badge.png" alt="FlowWright" width="120" height="120" />
</p>

# FlowWright Server

`@flowwright/server-host` is the deployable control plane for FlowWright teams. It
accepts work from the web app, API clients, schedules, and webhooks; applies
authentication, permissions, and policy; then coordinates execution and preserves the
result as a searchable operational record.

The host runs NestJS on Fastify, serves the [FlowWright web app](../web), and keeps its
domain logic in the framework-independent
[`@flowwright/control-plane`](../../packages/control-plane) package.

[FlowWright](../../README.md) · [Web app](../web/README.md) · [Worker](../worker/README.md)

## What the server owns

- **Projects and triggers** — register git-backed projects and start runs through the
  UI, API, schedules, or signed provider webhooks.
- **Execution coordination** — queue work, recover interrupted jobs, schedule recurring
  runs, and execute locally or delegate to a worker fleet.
- **Live and historical observability** — stream typed events over SSE and retain logs,
  tests, artifacts, comparisons, timing, and cache outcomes.
- **Access control** — authenticate browser sessions and bearer tokens, resolve roles
  into permissions, and enforce authorization at the HTTP boundary.
- **Governance** — apply policy, protect credentials, and write an audit trail for
  security and operational changes.
- **Operations** — expose health, metrics, storage, queue, backup, retention, runtime
  configuration, and worker-drain controls.
- **One production origin** — serve the built single-page application and `/api/*` from
  the same process and security boundary.

The local `flow` CLI does not require this service. The server and
[`flowwright-worker`](../worker) form the optional team application suite.

## Run it locally

Requirements: **Node.js 24+** and **pnpm 9**.

From the repository root:

```console
$ pnpm install
$ pnpm build
$ node apps/server/dist/main.js
```

The API and built web app are available at `http://localhost:4317`.

For development, run the server and Vite app together:

```console
$ pnpm dev
```

Or run only the API host with automatic TypeScript reload:

```console
$ pnpm dev:server
```

Authentication is required by default. On a new data directory, the secure bootstrap
creates the first administrator and emits a one-time credential to the server log. For
an intentionally open local instance, set `FW_AUTH=disabled`; never use that mode on an
untrusted network.

## Architecture

The application is deliberately a thin host around reusable control-plane and runtime
packages.

![FlowWright server architecture: clients pass through the NestJS and Fastify HTTP boundary into the framework-independent control plane, which coordinates the runtime, persistent state, artifacts, and workers.](assets/flowwright-server-architecture.svg)

| Layer | Responsibility |
|---|---|
| **`main.ts`** | Process bootstrap, configuration, state opening, secure initialization, signal handling, and graceful shutdown |
| **NestJS + Fastify host** | HTTP routing, raw-body capture, request observability, guards, static web delivery, and dependency injection |
| **`@flowwright/control-plane`** | Projects, queueing, scheduling, authentication, policy, audit, retention, and operational services |
| **`@flowwright/runtime`** | Execution, run state, event persistence, logs, artifacts, and recovery primitives |
| **`@flowwright/api-contract`** | Shared DTOs, schemas, and worker protocol definitions at every network boundary |
| **`flowwright-worker`** | Optional external execution capacity when work is delegated out of process |

`createNestHost()` is the single production and integration-test composition point. The
Nest modules receive already-constructed dependencies through explicit tokens; domain
packages do not import NestJS.

### Request lifecycle

Global guards execute in a defined order:

```text
request → rate limit → authentication → permission → controller → domain service
```

Request IDs and structured completion logs cover normal responses, downloads, and SSE
streams. Liveness, sign-in, signed webhooks, and static application assets have narrowly
defined public handling; protected operations always resolve an authenticated principal
and the permission required by the route.

## Security model

- `FW_AUTH=required` is the default. The server never becomes open merely because no
  user was configured — it bootstraps a first admin instead.
- Browser clients use an HttpOnly session cookie; automation and service accounts use
  bearer tokens.
- `/api/metrics` can use its own scrape credential through `FW_METRICS_TOKEN`.
- GitHub and GitLab webhook bodies are verified with `FW_WEBHOOK_SECRET` before their
  payloads are accepted.
- Project secret values are always encrypted at rest and are never returned by the API.
  For stronger key separation, provide `FW_SECRET_KEY` from a secret manager.
- Authorization is enforced by the server. Permission-aware UI is a usability layer,
  not a security control.
- Authentication-disabled mode treats every caller as an administrator and is intended
  only for isolated development.

## Configuration

Environment variables establish boot defaults. Operational settings can also be changed
at runtime through the web settings UI or `PATCH /api/config`.

| Variable | Default | Purpose |
|---|---:|---|
| `FW_AUTH` | `required` | Authentication mode: `required` or explicitly open `disabled` |
| `FW_DATA_DIR` | `.flowwright` | Persistent state, run logs, artifacts, and the default config-file location |
| `PORT` / `FW_SERVER_PORT` | `4317` | HTTP listen port |
| `FW_WORKERS` | `2` | In-process concurrency; use `0` to delegate execution to external workers |
| `FW_LOG_LEVEL` | `info` | Structured log threshold: `debug`, `info`, `warn`, or `error` |
| `FW_WEBHOOK_SECRET` | — | HMAC secret enabling GitHub and GitLab webhook ingestion |
| `FW_SECRET_KEY` | — | Encryption key for stored credentials |
| `FW_METRICS_TOKEN` | — | Dedicated bearer token for Prometheus scraping |
| `FW_RATE_LIMIT` | — | Maximum requests per client during the configured window |
| `FW_RATE_WINDOW_MS` | `60000` | Rate-limit window in milliseconds |
| `FW_ARTIFACT_QUOTA_BYTES` | — | Maximum retained artifact bytes |
| `FW_RETENTION_RUNS` | — | Maximum retained run count |
| `FW_RETENTION_DAYS` | — | Maximum retained run age |
| `FW_CONFIG_FILE` | `<data-dir>/flowwright.server.yaml` | Absolute or working-directory-relative config-as-code path |

Concurrency, log level, rate limiting, authentication mode, and retention settings have
runtime-aware implementations. Infrastructure changes such as port or data directory
require a restart.

### Configuration as code

When present, `flowwright.server.yaml` is authoritative over environment defaults for
the fields it declares. It can define operational settings and reconcile projects,
users, and secret references.

Reload it without stopping the process:

```console
$ kill -HUP <server-pid>
```

Operators with `settings:admin` can perform the same action through
`POST /api/admin/reload`. Safe operational and resource changes apply live; changes that
affect process infrastructure are reported as restart-required. An invalid reload keeps
the previous working configuration active.

See [configuration](https://docs.flowwright.dev/docs/self-hosting/configuration) for the schema, precedence rules, secret
references, and reconciliation behavior.

## API surface

All product endpoints use the `/api` prefix. DTOs and validators come from the versioned
[`@flowwright/api-contract`](../../packages/api-contract).

| Area | Representative endpoints |
|---|---|
| Health and identity | `/api/health`, `/healthz`, `/api/me`, `/api/auth/login`, `/api/auth/logout` |
| Projects | `/api/projects`, `/api/projects/:id`, credentials, `/api/projects/:id/run` |
| Runs | `/api/runs`, events, logs, tests, artifacts, comparison, cancel, retry, and replay |
| Workers and queue | `/api/workers`, worker drain and removal, queue and capacity views |
| Operations | `/api/config`, `/api/metrics`, storage, search, and system summaries |
| Governance | `/api/audit`, administrator users, service accounts, retention GC, and backup |
| Integrations | `/api/webhooks/github`, `/api/webhooks/gitlab` |

Live run events use `text/event-stream`. Upload and webhook routes retain the raw body
needed for IR ingestion and signature verification. The default maximum request body is
16 MiB.

## Execution modes

By default, the server starts an in-process queue and execution pool using
`FW_WORKERS=2`. This is the simplest single-node deployment.

Set `FW_WORKERS=0` when execution should be delegated to one or more
`flowwright-worker` processes. Server and workers must point to the same data directory;
workers advertise capacity and labels, claim compatible jobs, heartbeat while active,
and can be drained before maintenance.

See the [worker guide](https://docs.flowwright.dev/docs/self-hosting/worker) for the protocol, compatibility,
routing, and deployment model.

## Operations

- **Health** — public `GET /healthz` and `/api/health` endpoints support infrastructure
  probes and report the application health contract.
- **Metrics** — `GET /api/metrics` exposes Prometheus text format and supports a
  dedicated scrape token.
- **Retention** — automatic GC enforces configured age, count, and artifact quotas;
  administrators can trigger it explicitly.
- **Backup** — the admin backup endpoint produces a consistent operational backup for
  the current data directory.
- **Graceful shutdown** — `SIGTERM` and `SIGINT` stop HTTP traffic, schedulers, GC, and
  the local queue before closing persistent state.
- **Recovery** — process startup recovers interrupted queue state before accepting
  traffic.

## Source layout

```text
src/
  admin/          users, service accounts, backup, GC, and reload
  audit/          audit search and retrieval
  auth/           sessions, principals, roles, and global authorization guards
  common/         dependency tokens, request logs, raw-body and response helpers
  config/         runtime configuration endpoints
  fallback/       static web assets and single-page-app fallback
  health/         health and liveness routes
  projects/       project CRUD, secrets, and run triggers
  runs/           run lifecycle, streams, logs, tests, artifacts, and comparison
  system/         metrics, storage, queue, and search views
  webhooks/       signed provider ingestion
  workers/        fleet inspection, drain, and removal
  app.module.ts   route modules and ordered global guards
  host.ts         reusable Nest/Fastify composition
  main.ts         deployable process entry point
```

## Development commands

Run these from the repository root:

```console
$ pnpm dev:server                                      # watch-mode API host
$ pnpm --filter @flowwright/server-host typecheck      # strict TypeScript validation
$ pnpm --filter @flowwright/server-host test           # unit and HTTP integration tests
$ pnpm --filter @flowwright/server-host build          # production JavaScript
$ pnpm nx run api-e2e:e2e                              # end-to-end API suite
```

The host factory accepts injected stores, queues, executors, clocks, and ID generators,
which keeps HTTP tests deterministic and exercises the same composition used in
production.

## Production delivery

```console
$ pnpm build
$ node apps/server/dist/main.js
```

The full build places the web bundle in `apps/web/dist`; the server detects and serves
it alongside the API. The package is private and ships as the `flowwright-server`
application rather than as a standalone library.
