/**
 * @flowwright/provider-github — the GitHub App source-control adapter.
 *
 * Implements the provider-neutral `SourceControlProvider` contract from
 * `@flowwright/control-plane` using Octokit. This package is the only place a
 * GitHub SDK is imported; the server registers it in the
 * `SourceControlProviderRegistry` when a GitHub App is configured.
 */
export { GitHubAppProvider, buildGitHubProvider, type GitHubAppProviderConfig } from "./github-provider.js";
