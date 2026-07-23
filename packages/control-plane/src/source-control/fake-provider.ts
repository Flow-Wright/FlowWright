/**
 * An in-memory {@link SourceControlProvider}.
 *
 * Used by the adapter contract + isolation tests and to make the workspace
 * integration routes exercisable before a real GitHub/GitLab adapter exists
 *. It imports no external SDK and holds a deterministic, per-installation
 * set of repositories so two workspaces connecting different installations see
 * strictly disjoint repositories.
 */
import {
  SourceControlProviderError,
  type CheckRunInput,
  type CheckRunRef,
  type CheckRunUpdate,
  type CheckoutCredentialInput,
  type InstallationCallback,
  type NormalizedBranch,
  type NormalizedCommit,
  type NormalizedInstallation,
  type NormalizedOrgMember,
  type NormalizedPullRequest,
  type NormalizedRepository,
  type ProviderCapabilities,
  type ProviderStatusRef,
  type ProviderUserIdentity,
  type RawWebhookRequest,
  type RepositoryPage,
  type RunStatusInput,
  type RunStatusUpdate,
  type SourceControlEvent,
  type SourceControlProvider,
  type TemporaryCredential,
  type VerifiedWebhook,
} from "./provider-adapter.js";

/** Seed data for one fake installation. */
export interface FakeInstallationSeed {
  providerInstallationId: string;
  accountId: string;
  accountLogin: string;
  accountType?: string;
  repositorySelection?: string;
  permissions?: Record<string, string>;
  repositories: NormalizedRepository[];
  /** Multibranch scan: branches per repo id. Absent → the repo's default
   * branch is the only branch. */
  branches?: Record<string, NormalizedBranch[]>;
  /** Multibranch scan: which paths exist at which `repoId → ref → paths` (ref = branch
   * name for branch discovery, head SHA for PR discovery). */
  files?: Record<string, Record<string, string[]>>;
  /** Per-PR scan: open pull/merge requests per repo id. */
  pullRequests?: Record<string, NormalizedPullRequest[]>;
  /** Commit history: `repoId → ref → commits`, newest-first. Also indexed by sha
   * for `getCommit` (a ref name and a sha are both valid keys). */
  commits?: Record<string, Record<string, NormalizedCommit[]>>;
  /** Member sync: the installation account's members. */
  members?: NormalizedOrgMember[];
}

/** Build a normalized repository with sensible defaults for tests. */
export function fakeRepository(partial: Partial<NormalizedRepository> & Pick<NormalizedRepository, "providerRepositoryId" | "owner" | "name">): NormalizedRepository {
  const fullName = partial.fullName ?? `${partial.owner}/${partial.name}`;
  return {
    providerRepositoryId: partial.providerRepositoryId,
    owner: partial.owner,
    name: partial.name,
    fullName,
    cloneUrl: partial.cloneUrl ?? `https://fake.test/${fullName}.git`,
    webUrl: partial.webUrl ?? `https://fake.test/${fullName}`,
    defaultBranch: partial.defaultBranch ?? "main",
    visibility: partial.visibility ?? "private",
    archived: partial.archived ?? false,
    metadata: partial.metadata ?? {},
  };
}

export class FakeSourceControlProvider implements SourceControlProvider {
  readonly name: string;
  readonly displayName: string;
  private readonly caps: ProviderCapabilities;
  private readonly installations = new Map<string, FakeInstallationSeed>();
  /** Records status calls for test assertions (never a real provider). */
  readonly statusCalls: Array<RunStatusInput | RunStatusUpdate> = [];
  readonly revoked = new Set<string>();
  private readonly installUrlBuilder: ((state: string) => string) | undefined;
  private readonly verifyWebhookImpl: ((request: RawWebhookRequest) => VerifiedWebhook | null) | undefined;
  private readonly accountLinkUrlBuilder: ((state: string) => string) | undefined;
  private readonly exchangeUserOAuthImpl: ((code: string) => ProviderUserIdentity) | undefined;

  constructor(opts?: { name?: string; displayName?: string; capabilities?: Partial<ProviderCapabilities>; installations?: FakeInstallationSeed[]; installUrlBuilder?: (state: string) => string; verifyWebhook?: (request: RawWebhookRequest) => VerifiedWebhook | null; accountLinkUrlBuilder?: (state: string) => string; exchangeUserOAuth?: (code: string) => ProviderUserIdentity }) {
    this.name = opts?.name ?? "fake";
    this.displayName = opts?.displayName ?? "Fake Provider";
    this.installUrlBuilder = opts?.installUrlBuilder;
    this.verifyWebhookImpl = opts?.verifyWebhook;
    this.accountLinkUrlBuilder = opts?.accountLinkUrlBuilder;
    this.exchangeUserOAuthImpl = opts?.exchangeUserOAuth;
    this.caps = {
      commitStatus: true,
      richChecks: false,
      pullRequestComments: false,
      repositoryDiscovery: true,
      fileDiscovery: true,
      pullRequestDiscovery: true,
      memberDiscovery: true,
      ...(opts?.capabilities ?? {}),
    };
    for (const seed of opts?.installations ?? []) this.installations.set(seed.providerInstallationId, seed);
  }

  /** Register (or replace) an installation's seed data at runtime. */
  seed(installation: FakeInstallationSeed): void {
    this.installations.set(installation.providerInstallationId, installation);
  }

  capabilities(): ProviderCapabilities {
    return { ...this.caps };
  }

  private require(providerInstallationId: string): FakeInstallationSeed {
    const seed = this.installations.get(providerInstallationId);
    if (seed === undefined) {
      throw new SourceControlProviderError("provider_unavailable", `unknown fake installation "${providerInstallationId}"`);
    }
    return seed;
  }

  private toNormalized(seed: FakeInstallationSeed): NormalizedInstallation {
    return {
      providerInstallationId: seed.providerInstallationId,
      accountId: seed.accountId,
      accountLogin: seed.accountLogin,
      accountType: seed.accountType ?? "user",
      baseUrl: null,
      repositorySelection: seed.repositorySelection ?? "selected",
      permissions: seed.permissions ?? { contents: "read", metadata: "read", statuses: "write" },
    };
  }

  async completeInstallation(input: InstallationCallback): Promise<NormalizedInstallation> {
    return this.toNormalized(this.require(input.providerInstallationId));
  }

  /** Test hook: override refresh to return a health state or throw. */
  refreshBehavior: ((providerInstallationId: string) => NormalizedInstallation) | undefined;

  async refreshInstallation(providerInstallationId: string): Promise<NormalizedInstallation> {
    if (this.refreshBehavior !== undefined) return this.refreshBehavior(providerInstallationId);
    return this.toNormalized(this.require(providerInstallationId));
  }

  async listRepositories(providerInstallationId: string): Promise<RepositoryPage> {
    const seed = this.require(providerInstallationId);
    return { repositories: seed.repositories.map((r) => ({ ...r })), nextCursor: null };
  }

  async getRepository(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string): Promise<NormalizedRepository | null> {
    const seed = this.require(providerInstallationId);
    return seed.repositories.find((r) => r.providerRepositoryId === providerRepositoryId) ?? null;
  }

  /** Test hook: override branch listing to throw (provider-down fail-soft paths). */
  listBranchesBehavior: (() => NormalizedBranch[]) | undefined;

  async listBranches(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string): Promise<NormalizedBranch[]> {
    if (this.listBranchesBehavior !== undefined) return this.listBranchesBehavior();
    const seed = this.require(providerInstallationId);
    const explicit = seed.branches?.[providerRepositoryId];
    if (explicit !== undefined) return explicit.map((b) => ({ ...b }));
    // Default: the repo's default branch is the only branch.
    const repo = seed.repositories.find((r) => r.providerRepositoryId === providerRepositoryId);
    const name = repo?.defaultBranch ?? "main";
    return [{ name, commitSha: `sha-${name}` }];
  }

  async pathExistsAtRef(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string, path: string, ref: string): Promise<boolean> {
    const seed = this.require(providerInstallationId);
    // No `files` map seeded → the test doesn't model file presence; assume present (so routing/
    // consume tests don't have to seed a file at every event SHA). An explicit map is authoritative.
    if (seed.files === undefined) return true;
    return (seed.files[providerRepositoryId]?.[ref] ?? []).includes(path);
  }

  async listCommits(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string, ref: string): Promise<NormalizedCommit[]> {
    const seed = this.require(providerInstallationId);
    return (seed.commits?.[providerRepositoryId]?.[ref] ?? []).map((c) => ({ ...c }));
  }

  async getCommit(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string, sha: string): Promise<NormalizedCommit | null> {
    const seed = this.require(providerInstallationId);
    for (const commits of Object.values(seed.commits?.[providerRepositoryId] ?? {})) {
      const found = commits.find((c) => c.sha === sha);
      if (found !== undefined) return { ...found };
    }
    return null;
  }

  async listPullRequests(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string): Promise<NormalizedPullRequest[]> {
    const seed = this.require(providerInstallationId);
    return (seed.pullRequests?.[providerRepositoryId] ?? []).map((pr) => ({ ...pr }));
  }

  async listOrgMembers(providerInstallationId: string): Promise<NormalizedOrgMember[]> {
    const seed = this.require(providerInstallationId);
    return (seed.members ?? []).map((m) => ({ ...m }));
  }

  async exchangeUserOAuth(code: string): Promise<ProviderUserIdentity> {
    if (this.exchangeUserOAuthImpl === undefined) throw new SourceControlProviderError("not_supported", "fake account link not configured");
    return this.exchangeUserOAuthImpl(code);
  }

  accountLinkUrl(state: string): string | null {
    return this.accountLinkUrlBuilder?.(state) ?? null;
  }

  async verifyWebhook(request: RawWebhookRequest, _webhookSecret: string | undefined): Promise<VerifiedWebhook | null> {
    // Configurable for webhook-ingestion tests; the default rejects everything.
    return this.verifyWebhookImpl?.(request) ?? null;
  }

  async normalizeEvent(webhook: VerifiedWebhook): Promise<SourceControlEvent | null> {
    const p = webhook.payload;
    if (p === null || typeof p !== "object") return null;
    return p as SourceControlEvent;
  }

  async createRunStatus(input: RunStatusInput): Promise<ProviderStatusRef> {
    if (!this.caps.commitStatus) throw new SourceControlProviderError("not_supported", "commit status not supported");
    this.statusCalls.push(input);
    return { provider: this.name, installationId: input.installationId, repositoryId: input.repositoryId, sha: input.sha, ref: input.context ?? "" };
  }

  async updateRunStatus(_ref: ProviderStatusRef, input: RunStatusUpdate): Promise<void> {
    this.statusCalls.push(input);
  }

  /** Records check-run calls for test assertions (gated by the `richChecks` capability). */
  readonly checkRunCalls: Array<{ op: "create"; input: CheckRunInput } | { op: "update"; ref: CheckRunRef; input: CheckRunUpdate }> = [];
  private checkRunSeq = 0;

  async createCheckRun(input: CheckRunInput): Promise<CheckRunRef> {
    this.checkRunCalls.push({ op: "create", input });
    return { provider: this.name, installationId: input.installationId, repositoryId: input.repositoryId, sha: input.sha, checkRunId: `check-${++this.checkRunSeq}` };
  }

  async updateCheckRun(ref: CheckRunRef, input: CheckRunUpdate): Promise<void> {
    this.checkRunCalls.push({ op: "update", ref, input });
  }

  async createCheckoutCredential(input: CheckoutCredentialInput): Promise<TemporaryCredential> {
    return { token: `fake-checkout-token-${input.repositoryId}`, expiresAt: 0, username: "x-access-token" };
  }

  async revokeInstallation(providerInstallationId: string): Promise<void> {
    this.revoked.add(providerInstallationId);
  }

  // Redirect install only when a builder was configured (tests); else direct-id.
  installUrl(state: string): string | null {
    return this.installUrlBuilder?.(state) ?? null;
  }
}
