<p align="center">
  <img src="../../docs/assets/mascot-beaver-badge.png" alt="FlowWright" width="120" height="120" />
</p>

# @flowwright/provider-github

The GitHub source-control adapter for FlowWright — a GitHub App integration (built on
Octokit) that handles installation, repository discovery, webhook-driven runs, commit-status
reporting, and short-lived checkout credentials. It implements the provider-neutral adapter
contract so the control plane stays SDK-free.

[FlowWright](../../README.md) · [Server](../../apps/server/README.md) · [GitLab provider](../provider-gitlab/README.md)

## Use it

```ts
import { buildGitHubProvider } from "@flowwright/provider-github";

const provider = buildGitHubProvider({
  appId: process.env.FW_GITHUB_APP_ID!,
  privateKey: process.env.FW_GITHUB_PRIVATE_KEY!,
  webhookSecret: process.env.FW_GITHUB_WEBHOOK_SECRET!,
});

const repos = await provider.listRepositories(installationId, null);
const cred = await provider.checkoutCredential(installationId, repositoryId);
await provider.createRunStatus(/* run → commit status */);
```

The control plane resolves and injects the provider through the source-control registry;
you rarely construct it directly outside tests.

## Public surface

| Area | Main exports |
|---|---|
| Provider | `GitHubAppProvider`, `buildGitHubProvider`, `GitHubAppProviderConfig` |

Key adapter methods: `completeInstallation` / `refreshInstallation`, `listRepositories`,
`getRepository`, `listBranches`, `listPullRequests`, `checkoutCredential`, and
`createRunStatus`.

## Design boundary

- Implements the source-control adapter contract from the control plane against the GitHub
  App API — one of the interchangeable providers registered in the SCM registry.
- Normalizes GitHub payloads into FlowWright's provider-neutral shapes; the control plane
  never imports Octokit.
- Checkout credentials are short-lived and redacted; no secrets are persisted here.

See `docs/internal/27` (SCM1–SCM3) for the source-control design.

## Development

```console
$ pnpm --filter @flowwright/provider-github typecheck
$ pnpm --filter @flowwright/provider-github test
$ pnpm --filter @flowwright/provider-github build
```

Requires **Node.js 24+**. Licensed under [MIT](../../LICENSE).
