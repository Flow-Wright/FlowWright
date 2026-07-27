# Security policy

FlowWright is pre-release. We take security seriously and welcome reports.

## Reporting a vulnerability

Please report suspected vulnerabilities privately via GitHub's **"Report a vulnerability"**
advisory flow on the repository (Security → Advisories), or by email to
**security@flowwright.dev**. Do not open a public issue for a security report.

Include enough detail to reproduce: affected component (CLI, SDK, server, worker), version
or commit, and a proof of concept if you have one. We'll acknowledge your report and keep
you updated on remediation.

## Trust model

A few properties are important to understand when running FlowWright:

- **Loading `pipeline.ts` executes code.** A pipeline is real TypeScript. Running
  `flow run` (or a server/worker executing a project) runs the pipeline author's code on
  that machine. Only run pipelines you trust, the same way you'd only run a `Makefile` or
  npm `postinstall` script you trust.
- **The execution plan is the boundary.** Definition closures build a serializable plan;
  the executor runs the plan. This lets a plan be validated and **policy-checked** —
  required stages, forbidden commands, allowed container images — before a remote worker
  runs it. See [Architecture](https://docs.flowwright.dev/docs/concepts/architecture).
- **Secrets are redacted in the stream layer** and are never serialized into the
  execution plan. Project secret values are encrypted at rest and never returned by the
  API. Provide `FW_SECRET_KEY` from a secret manager for stronger key separation.
- **The server is secure by default.** Authentication is required unless explicitly
  disabled; the first admin is bootstrapped with a one-time password. `FW_AUTH=disabled`
  removes the identity boundary and is for isolated development only.
- **Worker trust is server-owned.** Trust-sensitive gates (prod, credential access) apply
  only to workers enrolled with a server-owned identity. A worker cannot assert `trusted`
  or `prod` for itself.

See the [self-hosting guide](https://docs.flowwright.dev/docs/self-hosting) for authentication, webhooks, policy,
and deployment details.
