/**
 * @flowwright/provider-gitlab — the GitLab source-control adapter.
 *
 * Implements the provider-neutral `SourceControlProvider` contract from
 * `@flowwright/control-plane` using OAuth + `@gitbeaker/rest`. This package is the
 * only place a GitLab SDK is imported; the server registers it in the
 * `SourceControlProviderRegistry` when a GitLab OAuth app is configured.
 */
export { GitLabProvider, buildGitLabProvider, type GitLabProviderConfig, type GitLabClient } from "./gitlab-provider.js";
