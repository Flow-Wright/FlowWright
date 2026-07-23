# FlowWright documentation

Write pipelines like real code. Run them anywhere.

FlowWright is a local-first, TypeScript-native pipeline engine. You author a typed
`pipeline.ts`, run it on your laptop, and run the exact same thing inside any CI
provider — or on an optional team server. These pages are the reference for using it.

## Start here

- **[Getting started](getting-started.md)** — install the `flow` CLI and run your first
  pipeline in a few minutes.
- **[Authoring pipelines](authoring.md)** — the `@flowwright/core` SDK: `pipeline`,
  `stage`, `sh`, conditions, the `needs` DAG, caching, artifacts, matrix, and parallel.
- **[CLI reference](cli.md)** — every `flow` command, its options, and output.

## Go deeper

- **[Plugins & shared libraries](plugins.md)** — reusable stage builders (`node`,
  `python`, `docker`, `git`, `cache`, `artifacts`, `std`) distributed as npm packages.
- **[CI integration](ci-integration.md)** — run FlowWright unchanged inside GitHub
  Actions, GitLab CI, or Jenkins, and migrate an existing Jenkinsfile.
- **[Architecture](architecture.md)** — how a pipeline becomes a validated execution
  plan, and why it runs the same everywhere.

## Run it for a team

- **[Server & workers](server.md)** — deploy the optional control plane and worker fleet.
- **[Deployment & operations](deployment.md)** — Compose, multi-host PostgreSQL + S3,
  Kubernetes, backups, and monitoring.
- **[Configuration](configuration.md)** — environment variables and config-as-code for
  the server and worker daemons.

## Contributing & security

- **[Contributing](../CONTRIBUTING.md)** — set up the repo and get a change merged.
- **[Security policy](../SECURITY.md)** — the trust model and how to report a vulnerability.

---

FlowWright is pre-release. The core workflow works end to end; APIs may still shift
before the first stable release. 🦫
