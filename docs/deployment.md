# Deployment & operations

How to run the FlowWright server and worker fleet in production. For what the
server *is* and its execution modes, read [Server & workers](server.md) first;
for every knob, see [Configuration](configuration.md).

## The image

The server and worker ship as one published image,
[`flowwrightdev/flowwright`](https://hub.docker.com/r/flowwrightdev/flowwright), built
for `linux/amd64` and `linux/arm64`. Which daemon runs is chosen by the command:

```console
$ docker run -d -p 4317:4317 -v flowwright-data:/data flowwrightdev/flowwright
```

| Tag | Moves | Use it for |
| --- | --- | --- |
| `X.Y.Z` | never | production — pin an exact release |
| `X.Y` | patch releases | production, if you want patches automatically |
| `latest` | every release | trying it out |
| `edge` | every merge to `main` | testing an unreleased fix |
| `sha-<short>` | never | reproducing one exact commit |

## Docker Compose (single host)

`compose.yml` runs the server plus a scalable worker pool against the published
image — no clone or local build needed:

```console
$ curl -O https://raw.githubusercontent.com/Flow-Wright/FlowWright/main/compose.yml
$ docker compose up -d                    # server + 1 worker
$ docker compose up -d --scale worker=4   # server + 4 workers
```

Pin a release with `FLOWWRIGHT_VERSION=0.1.0 docker compose up -d`.

To run your own build instead, `docker build -t flowwrightdev/flowwright:latest .`
from a clone first — compose picks up the local tag.

The server runs enqueue-only (`FW_WORKERS=0`); workers share the `data` volume
(SQLite queue, logs, artifacts). On first boot the server bootstraps an admin and
logs a one-time temporary password (also in `<dataDir>/initial-admin-password`).

Before going to production:

- Set **`FW_SECRET_KEY`** explicitly (32 bytes, 64-hex or base64) from a secret
  manager, and use the **same value** for server and workers. If unset, a key is
  generated onto the data volume — it works, but the key then lives next to the
  data it protects.
- Set `FW_WEBHOOK_SECRET` if you accept provider webhooks.
- Put the server behind TLS (any reverse proxy); the app serves plain HTTP on 4317.

## Multi-host fleet (PostgreSQL + S3)

For more than one host, drop the shared volume: point every server and worker at
the same PostgreSQL (`FW_DATABASE_URL`) and an S3-compatible bucket for artifacts
(`FW_ARTIFACTS_S3_BUCKET`). No shared filesystem is needed. Workers coordinate
through the shared store — they claim runs atomically, renew leases
(`FW_LEASE_MS`, default 60s), heartbeat, and can be drained before maintenance —
so you can add or remove workers freely.

Rolling upgrades: drain a worker, replace it, repeat; servers are stateless apart
from the store, so replace them one at a time behind your load balancer.

## Kubernetes

Two independent things can involve Kubernetes:

- **Running the daemons in a cluster** — the server and worker are ordinary
  12-factor containers: run each as a Deployment from `flowwrightdev/flowwright`
  (command `/app/apps/server/dist/main.js` or `/app/apps/worker/dist/main.js`),
  configure via env or a mounted config file (`FW_CONFIG_FILE`), probe
  `GET /healthz`, and back them with PostgreSQL + S3 as above. Send `SIGTERM` for graceful shutdown (traffic,
  schedulers, GC, and the queue stop before state closes).
- **Executing stages as Pods** — a worker can use the Kubernetes executor
  (`@flowwright/executor-k8s`): each container stage runs as a Pod driving the
  same execution-plan IR. Opt in on the worker with `FW_KUBERNETES=auto|required`
  (or a `kubernetes:` block in the worker config file) and
  `FW_KUBERNETES_NAMESPACE`; the kube client uses in-cluster credentials or
  `KUBECONFIG`. Docker takes precedence if both are enabled.

## Backups & retention

- **Server data** — the admin backup endpoint produces a consistent snapshot of
  the data directory; on PostgreSQL use your normal `pg_dump`/PITR tooling plus
  bucket versioning for artifacts.
- **Local CLI history** — `flow backup <path>`.
- **Retention** — automatic GC enforces `FW_RETENTION_DAYS`, `FW_RETENTION_RUNS`,
  and `FW_ARTIFACT_QUOTA_BYTES`; admins can trigger GC on demand.

Treat the data directory (or database + bucket) as sensitive: it holds execution
state, logs, artifacts, cache data, and encrypted key material.

## Monitoring

- `GET /healthz` (public) for liveness/readiness probes; `GET /api/health` for a
  richer authenticated view.
- `GET /api/metrics` in Prometheus text format, scraped with a dedicated
  `FW_METRICS_TOKEN`.
- Structured logs on stdout (`FW_LOG_LEVEL`).
