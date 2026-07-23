# Server & workers

The `flow` CLI is all you need to author and run pipelines locally. When a **team** needs
shared projects, triggers, queues, RBAC, audit records, central run history, and a web
UI, add the optional app suite:

- **`flowwright-server`** — API and web UI for projects, users, triggers, schedules,
  queues, run history, policies, and configuration.
- **`flowwright-worker`** — standalone process that claims and executes queued runs.

Your existing `pipeline.ts` files don't change — they run through the same execution
plan boundary described in [Architecture](architecture.md).

## Run the server

Requirements: **Node.js 24+** and **pnpm 9**. From a built repository:

```console
$ pnpm install
$ pnpm build
$ node apps/server/dist/main.js
```

The API and web app are served from one origin at `http://localhost:4317`.

For development, run the server and web app together with `pnpm dev`, or the API host
alone with `pnpm dev:server`.

## Authentication (secure by default)

Authentication is **required by default**. On a fresh data directory the server
bootstraps a first administrator and prints a one-time temporary password to the log (it
is also written to `<dataDir>/initial-admin-password`, mode `0600`). Log in once and set
your own password.

- **Browsers** sign in with username or email + password and receive an HttpOnly session
  cookie.
- **Automation** uses a bearer token: a per-user API token or a **service account**
  (a password-less, token-only user).
- **`/api/metrics`** can use its own scrape token via `FW_METRICS_TOKEN`.

Set `FW_AUTH=disabled` only for an isolated development instance — it treats every caller
as an administrator. Never use it on an untrusted network.

**Self-service registration** is closed by default. An admin can open it (Security
settings, `security.registrationMode: open` in the config file, or `FW_REGISTRATION_MODE=open`)
to let anyone who can reach the server create a `member` account with Default-workspace
access. When it's open, set a correct trusted-proxy boundary so per-IP abuse limits work.

## Projects, triggers, and runs

The server owns git-backed projects and starts runs from the UI, the API, schedules, or
signed provider webhooks:

| Area | Representative endpoints |
|---|---|
| Health & identity | `/api/health`, `/healthz`, `/api/me`, `/api/auth/login`, `/api/auth/logout` |
| Projects | `/api/projects`, `/api/projects/:id`, credentials, `/api/projects/:id/run` |
| Runs | `/api/runs`, events, logs, tests, artifacts, comparison, cancel, retry, replay |
| Workers & queue | `/api/workers`, drain/removal, queue and capacity views |
| Operations | `/api/config`, `/api/metrics`, storage, search, system summaries |
| Governance | `/api/audit`, admin users, service accounts, retention GC, backup |
| Integrations | `/api/webhooks/github`, `/api/webhooks/gitlab` |

Live run events stream over `text/event-stream` (SSE). GitHub and GitLab webhook bodies
are verified with `FW_WEBHOOK_SECRET` before they're accepted.

## Execution modes

By default the server runs an in-process execution pool (`FW_WORKERS=2`) — the simplest
single-node deployment.

Set **`FW_WORKERS=0`** to delegate execution to one or more `flowwright-worker`
processes. Workers advertise capacity and labels, atomically claim compatible jobs,
renew a lease while running, heartbeat, and can be drained before maintenance.

### Running a worker

```console
# terminal 1 — server with no in-process pool
$ FW_DATA_DIR=.flowwright FW_WORKERS=0 node apps/server/dist/main.js

# terminal 2 — a worker with 2 slots
$ FW_DATA_DIR=.flowwright FW_WORKERS=2 node apps/worker/dist/main.js
```

Add capacity by starting more worker processes against the same shared state. Queued runs
declare requirements (labels, capabilities, affinity, trust) and only a **compatible**,
non-draining worker claims them.

Workers coordinate through **shared state, not server HTTP** — they don't call the server
API to claim, lease, cancel, heartbeat, or publish progress.

## Deployment shapes

| Shape | Backend | Notes |
|---|---|---|
| **Single host** | Shared `FW_DATA_DIR` (SQLite) | Multiple worker processes on one host, or containers mounting the same volume. |
| **Multi-host fleet** | PostgreSQL + object storage | Point every server and worker at the same `FW_DATABASE_URL` and S3-compatible `FW_ARTIFACTS_S3_BUCKET`. No shared filesystem needed. |

## Policy & governance

Worker policy evaluates the validated execution plan **before** stages run:

| Rule | Effect |
|---|---|
| `requireStages` | Require named stage IDs/names to exist. |
| `forbidStages` | Reject plans containing named stages. |
| `forbidCommands` | Reject commands containing configured text. |
| `forbidShell` | Reject raw-shell steps. |
| `allowedContainers` | Restrict declared containers to an allow-list. |

Trust-sensitive gates (prod, credential access) apply only to **trusted** workers —
those enrolled with a server-owned identity via an enrollment token. A worker's
self-asserted labels are informational; it cannot claim `trusted` or `prod` for itself.

## Operations

- **Health** — public `GET /healthz` and `/api/health` for probes.
- **Metrics** — `GET /api/metrics` in Prometheus text format (dedicated scrape token).
- **Retention** — automatic GC enforces age, count, and artifact-byte quotas; admins can
  trigger it explicitly.
- **Backup** — an admin endpoint produces a consistent backup of the data directory.
- **Graceful shutdown** — `SIGTERM`/`SIGINT` stop traffic, schedulers, GC, and the queue
  before closing state; startup recovers interrupted queue state first.

Restrict access to the shared data directory — it holds execution state, logs, artifacts,
cache data, and key material.

## Configuration

Everything here is driven by environment variables and an optional config-as-code file.
See **[Configuration](configuration.md)** for the full reference.
