<p align="center">
  <img src="../../docs/assets/mascot-beaver-badge.png" alt="FlowWright" width="120" height="120" />
</p>

# FlowWright Worker

`@flowwright/worker-host` provides the deployable `flowwright-worker` process. It adds
execution capacity to the FlowWright team server by atomically claiming queued runs,
renewing their leases, enforcing execution policy, and writing ordered events, logs,
tests, and artifacts back to shared durable state.

Workers let the control-plane server concentrate on projects, triggers, API traffic,
security, and observability while execution scales independently across processes.

[FlowWright](../../README.md) · [Server guide](../server/README.md) · [Web app](../web/README.md) · [GitHub](https://github.com/Flow-Wright/FlowWright)

> [!NOTE]
> Workers coordinate queue work through **shared state**, not server HTTP.
> On a single host that is a shared `FW_DATA_DIR` (SQLite). For multi-host fleets,
> point every server and worker at the same PostgreSQL database (`FW_DATABASE_URL`)
> and object storage (`FW_ARTIFACTS_S3_BUCKET`) instead — no shared filesystem required.
> `FW_SERVER_URL` is only needed when a standalone worker must ask the control plane
> for provider checkout tokens.

## What a worker does

- **Registers capacity** — advertises its worker ID, host, process, concurrency,
  labels, version, protocol, active-run count, and heartbeat time.
- **Claims atomically** — each free execution slot claims one queued run, preventing
  two workers from starting the same job.
- **Leases work** — the worker renews ownership while a run is active; expired leases
  are requeued after a process or host failure.
- **Executes the same plan** — checks out the project, loads and validates its
  execution-plan IR, applies policy, and runs through the shared FlowWright runtime.
- **Publishes durable results** — records typed events, stage output, tests, artifacts,
  cache outcomes, terminal state, and worker attribution.
- **Observes cancellation** — polls shared state while renewing the lease and aborts
  execution when cancellation is requested.
- **Drains for maintenance** — stops claiming new work while allowing active runs to
  finish.
- **Refuses incompatible work** — compares the versioned worker protocol before
  claiming and exits when the server requires an incompatible protocol.

The local [`flow` CLI](../cli/README.md) executes pipelines itself and never uses this
daemon. Workers belong only to the optional team application suite.

## Run a worker locally

Requirements: **Node.js 24+**, **pnpm 9**, and an initialized server data directory.

Build the repository first:

```console
$ pnpm install
$ pnpm build
```

Start the server without its in-process execution pool:

```console
# terminal 1
$ FW_DATA_DIR=.flowwright-dev FW_WORKERS=0 node apps/server/dist/main.js
```

Then point a worker at the same directory:

```console
# terminal 2
$ FW_DATA_DIR=.flowwright-dev FW_WORKERS=2 node apps/worker/dist/main.js
```

For source development, the package scripts already use `.flowwright-dev`:

```console
# terminal 1
$ FW_WORKERS=0 pnpm dev:server

# terminal 2
$ FW_WORKERS=2 pnpm dev:worker
```

Open `http://localhost:4317`, register a project, and trigger a run. The worker appears
in the fleet view and claims work using its available slots.

## Execution lifecycle

![FlowWright worker architecture: the server enqueues a run in shared durable state; an available worker registers, checks protocol compatibility, atomically claims and leases the run, applies policy, executes it, renews the lease, and persists events and artifacts. An expired lease returns the run to the queue for recovery.](assets/flowwright-worker-architecture.svg)

1. `flowwright-server` writes a project run to the shared queue.
2. The worker verifies protocol compatibility and registers its inventory record.
3. Each available claim loop atomically takes the oldest queued project run and stamps a
   renewable lease.
4. The worker checks out the project, loads its pipeline, validates the plan, decrypts
   scoped secrets, and evaluates worker policy.
5. The runtime executes stages while a heartbeat renews the run lease and checks for
   cancellation.
6. Events and outputs are persisted throughout the run; completion clears the lease but
   retains the worker attribution.
7. If the worker disappears, the lease expires and a reaper makes the run claimable
   again.

The same worker-pool implementation is used for both server-hosted execution and the
standalone daemon. That keeps queue semantics, cancellation, leases, policy, and event
recording consistent across deployment modes.

## Configuration

| Variable | Default | Purpose |
|---|---:|---|
| `FW_DATA_DIR` | `.flowwright` | Shared server state, run logs, artifacts, cache, and default worker-config location |
| `FW_WORKERS` | `2` | Concurrent claim loops and maximum active runs in this process |
| `FW_CONCURRENCY` | `2` | Alias used when `FW_WORKERS` is not set |
| `FW_WORKER_LABELS` | — | Comma-separated inventory labels such as `linux,docker` |
| `FW_LOG_LEVEL` | `info` | Structured log threshold: `debug`, `info`, `warn`, or `error` |
| `FW_POLICY_FILE` | — | Working-directory-relative or absolute JSON policy file |
| `FW_SECRET_KEY` | generated/shared | Key used to decrypt stored credentials; must match the server's key material |
| `FW_SERVER_URL` | — | Control-plane base URL used to mint provider checkout tokens (see below) |
| `FW_CONFIG_FILE` | `<data-dir>/flowwright.worker.yaml` | Absolute or working-directory-relative config-as-code path |

`FW_WORKERS` takes precedence over `FW_CONCURRENCY`. Invalid concurrency values fall
back to `2`; a value of `0` starts no execution slots and does not register worker
capacity.

If `FW_SECRET_KEY` is unset, the worker loads the generated `secret.key` from the shared
data directory. In managed deployments, provide the same key to server and workers from
the same secret-management source.

### Provider checkout tokens

Standalone workers do **not** hold source-control App keys / OAuth secrets. For a
provider-triggered run they request a short-lived, read-only git checkout token from the
control plane — `POST {FW_SERVER_URL}/api/internal/runs/:id/checkout-credential`,
authenticated by the worker's enrolled identity (`FW_WORKER_NAME` + `FW_WORKER_TOKEN`).
Set `FW_SERVER_URL` (or the config file's `server.url`, which wins) to the server's base
URL. Queue execution still works without it; only authenticated provider checkout-token
minting is unavailable. Without a server URL *or* a worker identity, provider-triggered
runs fall back to a tokenless branch-tip clone.

### Configuration as code

The optional worker file is boot-only and authoritative over environment values that it
declares:

```yaml
# <FW_DATA_DIR>/flowwright.worker.yaml
concurrency: 4
labels: [linux, docker]
logLevel: info
policy:
  requireStages: [test]
  forbidCommands: ["rm -rf"]
  allowedContainers: ["node:24"]
```

Use `policyFile` instead of `policy` to load a JSON policy from disk. An inline policy
wins when both are present. Worker configuration does not reload in place; restart the
process after changing concurrency, labels, log level, or policy.

`FW_DATA_DIR` cannot be declared inside the file because the data directory determines
where the default file is found. See
[configuration](https://docs.flowwright.dev/docs/self-hosting/configuration) for file resolution and precedence.

## Policy enforcement

Worker policy evaluates the validated, serializable execution plan before stage
execution. Supported rules currently include:

| Rule | Effect |
|---|---|
| `requireStages` | Require named stage IDs or names to exist |
| `forbidStages` | Reject plans containing named stages |
| `forbidCommands` | Reject commands containing configured text |
| `forbidShell` | Reject raw-shell steps |
| `allowedContainers` | Restrict declared stage containers to an allow-list |

A policy failure is persisted as a durable run error with violations and marks the run
failed before stage execution begins.

Policy is an execution safeguard. Trust-sensitive gates (prod, credential access) apply
only to **trusted** workers — those enrolled with a server-owned identity via an
enrollment token. A worker's self-asserted labels are informational; only server-assigned
trusted labels are treated as a security boundary, so a worker cannot claim `trusted` or
`prod` for itself.

## Capacity and scaling

One worker process exposes `FW_WORKERS` execution slots. Add capacity by starting more
processes against the same `FW_DATA_DIR`:

```console
$ FW_DATA_DIR=/srv/flowwright FW_WORKERS=4 FW_WORKER_LABELS=linux,docker \
    node apps/worker/dist/main.js
```

The server should use `FW_WORKERS=0` when all execution is delegated. It can also retain
an in-process pool while standalone workers share the queue; every slot competes through
the same atomic claim operation.

### Routing

Queued runs declare requirements (labels, capabilities, affinity, and trust), and the
atomic claim only matches a **compatible** non-draining worker — labels and capabilities
route work, they are not merely inventory metadata. Scheduling also honours run priority,
per-project concurrency limits, and per-label pool quotas, with soft affinity as a
tie-breaker. See the
[worker guide](https://docs.flowwright.dev/docs/self-hosting/worker#labels-and-capabilities).

## Leases, recovery, and cancellation

- A claim is exclusive and carries a renewable lease. The default lease duration is 60
  seconds.
- Active workers renew leases and check cancellation once per second by default.
- Worker inventory heartbeats every five seconds by default.
- Startup and periodic reaping return expired project runs to the queue so another slot
  can claim them.
- A cancellation request written by the server is observed across processes and aborts
  checkout, setup, or execution.
- Durable run events preserve the failure or cancellation reason for reconnecting
  clients.

Remote-worker events are written immediately to the shared durable event log. The
server's SSE endpoint tails that log, so connected clients receive cross-process
progress without a direct worker-to-server network channel.

## Draining and shutdown

Draining and stopping are intentionally different:

- **Drain from the web UI or worker API** — the worker observes the inventory flag,
  stops claiming new runs, and allows in-flight work to finish. Use this before planned
  maintenance.
- **Send `SIGTERM` or `SIGINT`** — the process stops claiming, cancels active runs,
  waits for claim loops to exit, removes itself from inventory, closes state, and exits.
- **Unexpected process loss** — the worker cannot deregister or cancel cleanly; lease
  expiry and reaping recover its claimed runs.

For a no-interruption rollout, drain the worker, wait until its active count reaches
zero, then terminate the process.

## Failure behavior

The daemon fails fast rather than silently running with an unsafe configuration:

| Condition | Behavior |
|---|---|
| Shared state does not exist | Logs the missing path and exits non-zero |
| Worker config cannot be read or parsed | Reports the configuration error and exits |
| Policy file is missing or invalid JSON | Logs the policy error and exits |
| Worker/server protocols are incompatible | Claims no work and exits with code `3` |
| Store access fails during a running lease | Renewal is retried by later ticks; lease expiry enables recovery if the worker is lost |

Run startup under a service manager with restart and alerting policies so protocol or
configuration failures are visible to operators.

## Deployment model

Two supported shapes, by backend:

- **Single host (SQLite)** — server and workers share one `FW_DATA_DIR`: multiple worker
  processes on the host, or multiple containers mounting the same persistent volume.
- **Multi-host (PostgreSQL + object storage)** — point every server and worker at the
  same PostgreSQL database (`FW_DATABASE_URL`) and S3-compatible bucket
  (`FW_ARTIFACTS_S3_BUCKET`). Workers then need no shared filesystem, so a fleet can span
  hosts. See the
  [self-hosting guide](https://docs.flowwright.dev/docs/self-hosting#which-shape-to-run).

The worker does not call the server API to claim, lease, cancel, heartbeat, or publish
run progress, and it does not use a server bearer token. Network reachability to port
`4317` is not required for claiming work. If `FW_SERVER_URL` and worker identity are
configured, the worker calls the internal checkout-credential endpoint only for
provider-triggered checkout tokens. Restrict access to the shared data directory because
it contains execution state, logs, artifacts, cache data, and key material.

## Source layout

```text
src/
  config.ts    environment parsing and worker config-file merge
  main.ts      process bootstrap, policy loading, worker-pool composition,
               protocol preflight, signals, and shutdown
```

Most execution behavior lives in shared packages:

| Package | Worker responsibility |
|---|---|
| [`@flowwright/control-plane`](../../packages/control-plane) | Claim loops, leases, inventory, project checkout, policy, and cancellation |
| [`@flowwright/runtime`](../../packages/runtime) | Durable queue/state, plan execution, cache, events, logs, tests, and artifacts |
| [`@flowwright/core`](../../packages/core) | Execution-plan and policy contracts |
| [`@flowwright/api-contract`](../../packages/api-contract) | Worker protocol compatibility and config-file schema |

## Development commands

Run these from the repository root:

```console
$ pnpm dev:worker                                  # watch-mode worker daemon
$ pnpm --filter @flowwright/worker-host typecheck  # strict TypeScript validation
$ pnpm --filter @flowwright/worker-host test       # worker configuration tests
$ pnpm --filter @flowwright/worker-host build      # production JavaScript
$ pnpm gate                                        # repository-wide verification
```

Worker configuration is parsed through pure functions and tested independently. The
shared control-plane and runtime suites cover atomic claims, concurrent pools, lease
heartbeats, recovery, cancellation, drain, inventory, protocol compatibility, policy,
and durable event recording.
