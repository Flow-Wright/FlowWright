/**
 * The provider-neutral source-control adapter contract.
 *
 * The control plane depends only on this narrow interface plus a small set of
 * normalized models — it never imports a GitHub/GitLab SDK or payload type. A
 * provider adapter (GitHub, GitLab, the in-memory fake) translates its own API
 * and webhook payloads into these shapes at the adapter boundary; provider
 * specifics stop there. Capability differences are surfaced explicitly through
 * {@link ProviderCapabilities} so core code can degrade rather than assume.
 *
 * These types are deliberately server-side only (not on the wire): they carry
 * no serialization contract and may reference credential material in transit
 * (never persisted). The web/API DTOs live in `@flowwright/api-contract`.
 */

/** What a provider adapter can do. Core code requests a capability and degrades
 * explicitly when it is absent (GitHub checks vs. GitLab commit statuses). */
export interface ProviderCapabilities {
  commitStatus: boolean;
  richChecks: boolean;
  pullRequestComments: boolean;
  repositoryDiscovery: boolean;
  /** Can list a repo's branches and test whether a path exists at a ref — required
   * for multibranch auto-onboarding. Core degrades (no scan)
   * when false. */
  fileDiscovery: boolean;
  /** Can enumerate a repo's open pull/merge requests — required for per-PR
   * auto-onboarding. Core degrades (no PR scan) when false. */
  pullRequestDiscovery: boolean;
  /** Can list an org/group's members — required for org-member→workspace-member
   * mapping. Core degrades (no member sync) when false. */
  memberDiscovery: boolean;
}

/** A repository branch normalized from the provider API (auto-onboarding scan). */
export interface NormalizedBranch {
  name: string;
  /** Tip commit SHA — used to skip re-probing an unchanged branch. */
  commitSha: string;
}

/** A commit normalized from the provider API. */
export interface NormalizedCommit {
  sha: string;
  /** Subject line only (first line of the commit message, trimmed). */
  message: string;
  authorName: string | null;
  authorEmail: string | null;
  /** Epoch ms; null when the provider omits an author date. */
  authoredAt: number | null;
}

/** An open change (PR / MR) normalized for per-change auto-onboarding. Only open
 * changes are listed — closed/merged ones fall out of the scan and get archived. */
export interface NormalizedPullRequest {
  /** GitHub PR number / GitLab MR iid. */
  number: number;
  /** Source branch name. */
  headRef: string;
  /** Target branch name. */
  baseRef: string;
  /** Tip commit SHA of the source branch — the `lastScanSha` key + probe ref. */
  headSha: string;
  /** True when the head repo differs from the base repo (untrusted fork boundary). */
  fork: boolean;
  author: { id: string; login: string };
}

/** An org/group member normalized for workspace-member mapping. */
export interface NormalizedOrgMember {
  /** Provider's immutable user id — matched against a proven external identity. */
  providerUserId: string;
  login: string;
  /** Coarse provider role mapped to a workspace role by the sync. */
  role: "admin" | "member" | "guest";
}

/** A provider user identity proven via the OAuth account-link flow. */
export interface ProviderUserIdentity {
  providerUserId: string;
  login: string;
}

/** A repository as normalized from the provider API. Identity is the immutable
 * `providerRepositoryId`, never the mutable name/URL. */
export interface NormalizedRepository {
  providerRepositoryId: string;
  owner: string;
  name: string;
  fullName: string;
  cloneUrl: string;
  webUrl: string;
  defaultBranch: string | null;
  visibility: string | null;
  archived: boolean;
  /** Provider-specific diagnostic metadata; core behavior must not depend on it. */
  metadata: Record<string, unknown>;
}

/** One page of discovered repositories. */
export interface RepositoryPage {
  repositories: NormalizedRepository[];
  nextCursor: string | null;
}

/** Per-installation auth material, resolved by the service from the
 * installation's credential references and passed to auth-needing adapter methods.
 * Never persisted by the store as-is (the credential system owns encryption).
 * Providers whose auth is instance-level config (GitHub App) ignore this. */
export interface InstallationAuth {
  /** Access token to authenticate provider API calls (e.g. a GitLab OAuth token). */
  token?: string;
  /** Per-installation webhook signing secret (e.g. a GitLab `X-Gitlab-Token`). */
  webhookSecret?: string;
}

/** OAuth/token credential material an adapter hands back for the service to persist
 * as credentials. Absent for providers with instance-level auth (GitHub). */
export interface InstallationCredentials {
  token?: string;
  refreshToken?: string;
  /** Absolute access-token expiry (ms since epoch), for refresh-on-demand. */
  expiresAt?: number;
  webhookSecret?: string;
}

/** A normalized installation as resolved from a provider callback/refresh. */
export interface NormalizedInstallation {
  providerInstallationId: string;
  accountId: string;
  accountLogin: string;
  /** `user` | `organization` | `group` (provider-neutral). */
  accountType: string;
  baseUrl: string | null;
  /** `all` | `selected`. */
  repositorySelection: string;
  /** Granted permissions the provider reports, e.g. `{ contents: "read" }`. */
  permissions: Record<string, string>;
  /** Auth material for the service to persist as credential references; the
   * store never keeps it inline. Absent for instance-auth providers (GitHub). */
  credentials?: InstallationCredentials;
  /** Health the provider reports on refresh: the reconciler applies it. Absent
   * → active. A thrown refresh is treated as transient (degraded). */
  state?: "active" | "suspended" | "revoked";
  /** Account/namespace avatar URL when the provider reports one. Absent/null →
   * the stored value is preserved. */
  avatarUrl?: string | null;
}

/** Input to complete an installation. Direct-id for the fake; an OAuth `code` for
 * GitLab; a resolved App installation id for GitHub. */
export interface InstallationCallback {
  providerInstallationId: string;
  baseUrl?: string | null;
  /** OAuth authorization code from a redirect callback. */
  code?: string;
  /** Client secret / app credentials for the exchange, when the adapter needs them. */
  auth?: InstallationAuth;
}

/** The small internal envelope every provider event normalizes into.
 * Contains no access token, webhook secret, or raw sensitive payload field. */
export interface SourceControlEvent {
  provider: string;
  installationId: string;
  repositoryId: string;
  deliveryId: string;
  type: "push" | "pull_request" | "tag" | "manual";
  action?: string;
  ref: string;
  sha: string;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  changeNumber?: number;
  /** Short branch name for a push (derived from `ref`), for multibranch routing/scan. */
  branch?: string;
  /** True when a push deletes the ref (branch/tag removed). Reserved: no adapter
   * sets it and nothing reads it. A deleted branch is reconciled by the periodic
   * full scan, not by its own event — the event-time scan is repo-scoped and
   * cannot archive. */
  deleted?: boolean;
  sender: { id: string; login: string };
  /** True when the event originates from a fork (untrusted-code boundary). */
  fork: boolean;
  receivedAt: string;
}

/** A verified webhook, past signature checking, ready to normalize. */
export interface VerifiedWebhook {
  provider: string;
  deliveryId: string;
  eventType: string;
  /** The parsed, schema-validated payload (provider-specific; adapter-only). */
  payload: unknown;
}

/** A raw inbound webhook request (raw bytes required for signature verification). */
export interface RawWebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
}

/** Normalized run status the provider reports back on the triggering commit. */
export type NormalizedRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "skipped" | "timed_out";

export interface RunStatusInput {
  installationId: string;
  repositoryId: string;
  /** `owner/name` hint so the adapter can avoid a lookup; optional. */
  repositoryFullName?: string;
  sha: string;
  status: NormalizedRunStatus;
  description?: string;
  detailsUrl?: string | null;
  context?: string;
  /** Per-installation auth; ignored by instance-auth providers. */
  auth?: InstallationAuth;
}

export interface RunStatusUpdate {
  status: NormalizedRunStatus;
  description?: string;
  detailsUrl?: string | null;
}

/** An opaque reference to a created provider status/check, persisted so updates
 * survive restarts. */
export interface ProviderStatusRef {
  provider: string;
  installationId: string;
  repositoryId: string;
  sha: string;
  ref: string;
}

/** A single file/line annotation on a check run (GitHub Checks API). */
export interface CheckAnnotation {
  path: string;
  startLine: number;
  endLine: number;
  level: "failure" | "warning" | "notice";
  message: string;
  title?: string;
}

/** Rich output for a check run — a title/summary plus optional markdown detail and
 * file/line annotations (only populated when the data supports it). */
export interface CheckOutput {
  title: string;
  summary: string;
  text?: string;
  annotations?: CheckAnnotation[];
}

/** Create a rich check run for a run's commit (the Checks-API alternative to a plain
 * commit status). Only meaningful when `capabilities.richChecks` is true. */
export interface CheckRunInput {
  installationId: string;
  repositoryId: string;
  repositoryFullName?: string;
  sha: string;
  status: NormalizedRunStatus;
  /** Check run name (shown as the check title in the PR). */
  name: string;
  detailsUrl?: string | null;
  output?: CheckOutput;
  auth?: InstallationAuth;
}

export interface CheckRunUpdate {
  status: NormalizedRunStatus;
  detailsUrl?: string | null;
  output?: CheckOutput;
}

/** Opaque reference to a created check run, persisted so later updates target it. */
export interface CheckRunRef {
  provider: string;
  installationId: string;
  repositoryId: string;
  sha: string;
  checkRunId: string;
}

/** A short-lived, repository-scoped checkout credential (never a long-lived token). */
export interface CheckoutCredentialInput {
  installationId: string;
  repositoryId: string;
  /** Event SHA to validate/check out, when known (present for triggered runs). */
  sha?: string;
  /** Per-installation auth; ignored by instance-auth providers. */
  auth?: InstallationAuth;
}

export interface TemporaryCredential {
  /** Opaque token value; the caller registers it for redaction and discards it. */
  token: string;
  /** Absolute expiry (ms since epoch). */
  expiresAt: number;
  /** Where to use it (the clone URL with embedded auth, when the provider needs it). */
  username?: string;
}

/**
 * The narrow provider interface the control plane depends on. Adapters translate
 * their SDK/webhook payloads into the normalized models above; the exact shape
 * may evolve, but the responsibilities stay separated.
 */
export interface SourceControlProvider {
  /** Adapter key, e.g. `github`, `gitlab`, `fake`. */
  readonly name: string;
  /** Human-facing display name. */
  readonly displayName: string;
  /** What this adapter supports; core code degrades when a capability is false. */
  capabilities(): ProviderCapabilities;
  completeInstallation(input: InstallationCallback): Promise<NormalizedInstallation>;
  refreshInstallation(providerInstallationId: string, baseUrl: string | null, auth?: InstallationAuth): Promise<NormalizedInstallation>;
  listRepositories(providerInstallationId: string, baseUrl: string | null, cursor?: string, auth?: InstallationAuth): Promise<RepositoryPage>;
  getRepository(providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, auth?: InstallationAuth): Promise<NormalizedRepository | null>;
  /** List a repository's branches (bounded page), newest-first where the API allows.
   * Only meaningful when `capabilities.fileDiscovery` is true. */
  listBranches(providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, auth?: InstallationAuth): Promise<NormalizedBranch[]>;
  /** Whether `path` exists in the repository at `ref` (a branch/commit). Only
   * meaningful when `capabilities.fileDiscovery` is true. */
  pathExistsAtRef(providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, path: string, ref: string, auth?: InstallationAuth): Promise<boolean>;
  /** List the most recent ~50 commits on `ref`. Optional — providers that don't
   * implement it leave commit history unavailable to callers. */
  listCommits?(providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, ref: string, auth?: InstallationAuth): Promise<NormalizedCommit[]>;
  /** Fetch a single commit by SHA, or null when it doesn't exist. Optional — see
   * {@link listCommits}. */
  getCommit?(providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, sha: string, auth?: InstallationAuth): Promise<NormalizedCommit | null>;
  /** List a repository's open pull/merge requests (bounded page). Optional — only
   * providers whose `capabilities.pullRequestDiscovery` is true implement it; the
   * scan skips PR discovery otherwise. */
  listPullRequests?(providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, auth?: InstallationAuth): Promise<NormalizedPullRequest[]>;
  /** List an org/group's members (including inherited members for nested groups).
   * Optional — only providers whose `capabilities.memberDiscovery` is true implement
   * it; member sync is a no-op otherwise. */
  listOrgMembers?(providerInstallationId: string, baseUrl: string | null, accountLogin: string, auth?: InstallationAuth): Promise<NormalizedOrgMember[]>;
  /** Exchange a user-OAuth authorization `code` for the acting user's provider
   * identity (account-link flow). Uses the app's own client credentials; the
   * resulting user token is used only to read identity and is never persisted. */
  exchangeUserOAuth?(code: string, baseUrl: string | null): Promise<ProviderUserIdentity>;
  /** Redirect URL to start the user-OAuth account-link flow, carrying the signed
   * `state`. Providers without user OAuth return null. */
  accountLinkUrl?(state: string): string | null;
  verifyWebhook(request: RawWebhookRequest, webhookSecret: string | undefined): Promise<VerifiedWebhook | null>;
  normalizeEvent(webhook: VerifiedWebhook): Promise<SourceControlEvent | null>;
  createRunStatus(input: RunStatusInput): Promise<ProviderStatusRef>;
  updateRunStatus(ref: ProviderStatusRef, input: RunStatusUpdate): Promise<void>;
  /** Create a rich check run (Checks-API path). Optional — only providers whose
   * `capabilities.richChecks` is true implement it; the reporter falls back to a
   * commit status otherwise. */
  createCheckRun?(input: CheckRunInput): Promise<CheckRunRef>;
  updateCheckRun?(ref: CheckRunRef, input: CheckRunUpdate): Promise<void>;
  createCheckoutCredential(input: CheckoutCredentialInput): Promise<TemporaryCredential>;
  revokeInstallation(providerInstallationId: string, baseUrl: string | null, auth?: InstallationAuth): Promise<void>;
  /** Redirect-install URL for a browser-driven connect flow, carrying the
   * signed `state`. Providers without a redirect install return null; the connect
   * service then requires the direct-id path. */
  installUrl?(state: string): string | null;
  /** Extract the local-routing installation reference from a raw webhook BEFORE
   * signature verification: providers with a per-installation webhook secret
   * (GitLab) need the installation resolved first to fetch its secret. Providers
   * with an instance/HMAC secret (GitHub) omit this. */
  peekInstallationRef?(request: RawWebhookRequest): { providerInstallationId?: string; providerRepositoryId?: string } | null;
  /** Verify the *app*-level credentials authenticate against the provider, WITHOUT an
   * installation (admin "test connection"). GitHub can prove appId+privateKey via a
   * JWT-signed app-identity call; providers whose auth is per-user OAuth (GitLab) omit this,
   * and the service reports the test as unsupported. `detail` must never leak secret material. */
  verifyAppCredentials?(): Promise<{ ok: boolean; detail?: string }>;
}

export class SourceControlProviderError extends Error {
  constructor(
    readonly code: "provider_unavailable" | "not_supported",
    message: string,
  ) {
    super(message);
    this.name = "SourceControlProviderError";
  }
}

/** Dispatches by *config id* (multiple app configurations — many app configs of the same
 * provider coexist, each under its own id). For the single-app case the id equals the
 * provider name (the backfilled default), so the convenience forms below key by name.
 * Fail-closed: an unknown id rejects rather than silently no-op'ing. */
export class SourceControlProviderRegistry {
  private readonly providers = new Map<string, SourceControlProvider>();
  /** Convenience: each adapter registered under its provider name as the config id
   * (the single-app / test case where `configId === provider`). */
  constructor(providers: SourceControlProvider[] = []) {
    for (const p of providers) this.providers.set(p.name, p);
  }
  register(provider: SourceControlProvider, id: string = provider.name): void {
    this.providers.set(id, provider);
  }
  /** Remove every registered provider. */
  clear(): void {
    this.providers.clear();
  }
  /** Atomically replace the registered set, each adapter under its config id (   * rebuild from DB config after an admin edits a provider app, mutating this shared
   * instance in place so every `ctx.providerRegistry` holder sees the new adapters). */
  replaceAll(entries: Array<{ id: string; provider: SourceControlProvider }>): void {
    this.providers.clear();
    for (const e of entries) this.providers.set(e.id, e.provider);
  }
  has(configId: string): boolean {
    return this.providers.has(configId);
  }
  names(): string[] {
    return [...this.providers.keys()];
  }
  /** Resolve a provider by config id or throw fail-closed. */
  get(configId: string): SourceControlProvider {
    const provider = this.providers.get(configId);
    if (provider === undefined) {
      throw new SourceControlProviderError("provider_unavailable", `no source-control provider config "${configId}"`);
    }
    return provider;
  }
  list(): SourceControlProvider[] {
    return [...this.providers.values()];
  }
  /** Every registered adapter with its config id (multiple app configurations): lets callers
   * surface the id that addresses this specific app, which `list` erases. */
  entries(): Array<{ id: string; provider: SourceControlProvider }> {
    return [...this.providers.entries()].map(([id, provider]) => ({ id, provider }));
  }
}

/** Decrypted, plaintext provider *app* config used to construct an adapter.
 * Fields are provider-specific; a factory reads only what it needs. Resolved from the
 * DB-backed config + its instance-scoped secret credential, never persisted as-is. */
export interface ResolvedProviderAppConfig {
  provider: string;
  appId?: string;
  appSlug?: string;
  clientId?: string;
  clientSecret?: string;
  privateKey?: string;
  webhookSecret?: string;
  baseUrl?: string;
  /** OAuth callback URL (derived from the server's externalBaseUrl). */
  redirectUri?: string;
  /** OAuth callback URL for the user account-link flow (derived from externalBaseUrl). */
  accountRedirectUri?: string;
}

/** App-layer-supplied adapter constructors, keyed by provider name. control-plane
 * stays SDK-free — it never imports `GitHubAppProvider`/`GitLabProvider`; the host
 * (server/worker) injects these so {@link rebuildProviderRegistry} can build the
 * registry from DB config. A factory returns `null` when the config is insufficient. */
export type ProviderAdapterFactories = Record<string, (config: ResolvedProviderAppConfig) => SourceControlProvider | null>;
