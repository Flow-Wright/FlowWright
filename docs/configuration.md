# Configuration

The [server](server.md) and worker daemons are configured with environment variables and
an optional **config-as-code** file. The file is authoritative over environment defaults
for the fields it declares. Secrets are never written as literals in the file — only as
indirections.

Precedence, lowest to highest: **defaults < env < DB override < config file.**

## Server environment variables

| Variable | Default | Purpose |
|---|---:|---|
| `FW_AUTH` | `required` | Authentication mode: `required`, or explicitly open `disabled`. |
| `FW_DATA_DIR` | `.flowwright` | Persistent state, run logs, artifacts, and default config-file location. |
| `PORT` / `FW_SERVER_PORT` | `4317` | HTTP listen port. |
| `FW_WORKERS` | `2` | In-process concurrency; `0` delegates execution to external workers. |
| `FW_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. |
| `FW_WEBHOOK_SECRET` | — | HMAC secret enabling GitHub/GitLab webhook ingestion. |
| `FW_SECRET_KEY` | — | Encryption key for project secrets and credentials. |
| `FW_METRICS_TOKEN` | — | Dedicated bearer token for Prometheus scraping. |
| `FW_REGISTRATION_MODE` | `closed` | `open` allows self-service member sign-up. |
| `FW_RATE_LIMIT` | — | Max requests per client during the window. |
| `FW_RATE_WINDOW_MS` | `60000` | Rate-limit window in milliseconds. |
| `FW_ARTIFACT_QUOTA_BYTES` | — | Max retained artifact bytes. |
| `FW_RETENTION_RUNS` | — | Max retained run count. |
| `FW_RETENTION_DAYS` | — | Max retained run age. |
| `FW_DATABASE_URL` | — | PostgreSQL URL for a multi-host fleet (instead of SQLite). |
| `FW_ARTIFACTS_S3_BUCKET` | — | S3-compatible bucket for shared artifacts in a fleet. |
| `FW_CONFIG_FILE` | `<data-dir>/flowwright.server.yaml` | Config-as-code path. |

Concurrency, log level, rate limiting, authentication mode, and retention apply at
runtime. Infrastructure changes such as port or data directory require a restart.

## Worker environment variables

| Variable | Default | Purpose |
|---|---:|---|
| `FW_DATA_DIR` | `.flowwright` | Shared server state and default worker-config location. |
| `FW_WORKERS` | `2` | Concurrent claim loops / max active runs in this process. |
| `FW_CONCURRENCY` | `2` | Alias used when `FW_WORKERS` is unset (`FW_WORKERS` wins). |
| `FW_WORKER_LABELS` | — | Comma-separated inventory labels, e.g. `linux,docker`. |
| `FW_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. |
| `FW_POLICY_FILE` | — | JSON policy file (working-directory-relative or absolute). |
| `FW_SECRET_KEY` | generated/shared | Key to decrypt project secrets; must match the server's key material. |
| `FW_SERVER_URL` | — | Control-plane base URL used to mint provider checkout tokens. |
| `FW_CONFIG_FILE` | `<data-dir>/flowwright.worker.yaml` | Config-as-code path. |

A value of `0` starts no execution slots and does not register worker capacity. If
`FW_SECRET_KEY` is unset, the worker loads `secret.key` from the shared data directory —
in managed deployments, provide the same key to server and workers from one source.

## Config-as-code

When present, `flowwright.server.yaml` is authoritative over environment defaults for the
fields it declares, and can also reconcile projects, users, and secret references.

Reload it without stopping the server:

```console
$ kill -HUP <server-pid>
```

Operators with `settings:admin` can do the same through `POST /api/admin/reload`. Safe
operational and resource changes apply live; changes that affect process infrastructure
are reported as restart-required. An invalid reload keeps the previous working
configuration active.

### Worker config file

The worker file is **boot-only** — restart the process after changing it:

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

Use `policyFile` instead of `policy` to load a JSON policy from disk; an inline policy
wins when both are present. `FW_DATA_DIR` cannot be declared inside the file, because the
data directory determines where the default file is found.

## Secrets

Never put secret values as literals in a config file. Reference them indirectly:

```yaml
security:
  secretKey: { fromEnv: FW_SECRET_KEY }
  webhookSecret: { fromFile: /run/secrets/webhook }
```

Only `{ fromEnv }` and `{ fromFile }` indirections are allowed for secret fields. Project
secret values are always encrypted at rest and are never returned by the API.
