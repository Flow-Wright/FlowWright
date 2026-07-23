/**
 * GitLab source-control provider.
 *
 * The second adapter, proving the domain model is provider-neutral: it implements
 * the same `SourceControlProvider` contract as GitHub, but authenticates each
 * installation with a per-installation **OAuth access token** (the service resolves
 * + refreshes it and passes it via `auth`), where GitHub used an instance-level App
 * key. REST resource calls go through `@gitbeaker/rest` (which authenticates with the
 * OAuth token, so the same client serves per-user permissions later); the OAuth
 * token endpoints (`/oauth/token`) use plain fetch. Both are injectable so tests run
 * fully offline.
 */
import { Gitlab } from "@gitbeaker/rest";
import {
  SourceControlProviderError,
  type CheckoutCredentialInput,
  type InstallationAuth,
  type NormalizedBranch,
  type NormalizedCommit,
  type InstallationCallback,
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
} from "@flowwright/control-plane";

/** The narrow slice of the GitLab REST client this adapter uses (so tests inject a fake). */
export interface GitLabClient {
  Projects: {
    all(options?: Record<string, unknown>): Promise<GitLabProject[]>;
    show(projectId: string | number): Promise<GitLabProject>;
  };
  CommitStatuses: {
    add(projectId: string | number, sha: string, state: string, options?: Record<string, unknown>): Promise<unknown>;
  };
  Branches: {
    all(projectId: string | number, options?: Record<string, unknown>): Promise<Array<{ name?: string; commit?: { id?: string } }>>;
  };
  Commits: {
    all(projectId: string | number, options?: Record<string, unknown>): Promise<GitLabCommit[]>;
    show(projectId: string | number, sha: string): Promise<GitLabCommit>;
  };
  RepositoryFiles: {
    show(projectId: string | number, filePath: string, ref: string): Promise<unknown>;
  };
  MergeRequests?: {
    all(options?: Record<string, unknown>): Promise<GitLabMergeRequest[]>;
  };
  GroupMembers?: {
    all(groupId: string | number, options?: Record<string, unknown>): Promise<GitLabGroupMember[]>;
  };
}

interface GitLabCommit {
  id?: string;
  title?: string;
  message?: string;
  author_name?: string;
  author_email?: string;
  authored_date?: string;
}

interface GitLabMergeRequest {
  iid?: number;
  source_branch?: string;
  target_branch?: string;
  sha?: string;
  source_project_id?: number;
  target_project_id?: number;
  author?: { id?: number; username?: string };
}

interface GitLabGroupMember {
  id?: number;
  username?: string;
  access_level?: number;
}

interface GitLabProject {
  id: number;
  name?: string;
  path_with_namespace?: string;
  http_url_to_repo?: string;
  web_url?: string;
  default_branch?: string | null;
  visibility?: string;
  archived?: boolean;
  namespace?: { path?: string; full_path?: string };
}

export interface GitLabProviderConfig {
  /** GitLab base URL; default gitlab.com. Self-managed points at the instance. */
  baseUrl?: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** OAuth callback URL for the user account-link flow; absent → linking unsupported. */
  accountRedirectUri?: string;
  /** Injectable OAuth-scope for the authorize URL; default `api`. */
  scope?: string;
  /** Injectable REST client (tests); default builds a real `@gitbeaker` client. */
  clientFactory?: (baseUrl: string, token: string) => GitLabClient;
  /** Injectable fetch for OAuth token endpoints (tests); default global fetch. */
  fetch?: typeof fetch;
}

const GITLAB_CLOUD = "https://gitlab.com";
/** Cloud metadata endpoint — always blocked regardless of allowlists. */
const METADATA_HOST = "169.254.169.254";

export class GitLabProvider implements SourceControlProvider {
  readonly name = "gitlab";
  readonly displayName = "GitLab";
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;
  private readonly accountRedirectUri: string | undefined;
  private readonly scope: string;
  private readonly makeClient: (baseUrl: string, token: string) => GitLabClient;
  private readonly fetchImpl: typeof fetch;

  constructor(config: GitLabProviderConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? GITLAB_CLOUD);
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.redirectUri = config.redirectUri;
    this.accountRedirectUri = config.accountRedirectUri;
    this.scope = config.scope ?? "api";
    this.fetchImpl = config.fetch ?? fetch;
    this.makeClient =
      config.clientFactory ??
      ((baseUrl, token) => new Gitlab({ host: baseUrl, oauthToken: token }) as unknown as GitLabClient);
  }

  capabilities(): ProviderCapabilities {
    return { commitStatus: true, richChecks: false, pullRequestComments: true, repositoryDiscovery: true, fileDiscovery: true, pullRequestDiscovery: true, memberDiscovery: true };
  }

  installUrl(state: string): string {
    const q = new URLSearchParams({ client_id: this.clientId, redirect_uri: this.redirectUri, response_type: "code", state, scope: this.scope });
    return `${this.baseUrl}/oauth/authorize?${q.toString()}`;
  }

  accountLinkUrl(state: string): string | null {
    if (this.accountRedirectUri === undefined) return null;
    // `read_user` is enough to read the acting user's identity for account linking.
    const q = new URLSearchParams({ client_id: this.clientId, redirect_uri: this.accountRedirectUri, response_type: "code", state, scope: "read_user" });
    return `${this.baseUrl}/oauth/authorize?${q.toString()}`;
  }

  async exchangeUserOAuth(code: string): Promise<ProviderUserIdentity> {
    if (this.accountRedirectUri === undefined) throw new SourceControlProviderError("not_supported", "GitLab account link is not configured");
    const tokens = await this.exchange({ grant_type: "authorization_code", code, redirect_uri: this.accountRedirectUri });
    const user = await this.getJson<{ id: number; username: string }>("/api/v4/user", tokens.access_token);
    return { providerUserId: String(user.id), login: user.username };
  }

  async completeInstallation(input: InstallationCallback): Promise<NormalizedInstallation> {
    if (input.code === undefined) throw new SourceControlProviderError("not_supported", "GitLab install requires an OAuth code");
    const tokens = await this.exchange({ grant_type: "authorization_code", code: input.code, redirect_uri: this.redirectUri });
    const user = await this.getJson<{ id: number; username: string; avatar_url?: string | null }>("/api/v4/user", tokens.access_token);
    return {
      providerInstallationId: String(user.id),
      accountId: String(user.id),
      accountLogin: user.username,
      accountType: "user",
      baseUrl: this.baseUrl === GITLAB_CLOUD ? null : this.baseUrl,
      repositorySelection: "all",
      permissions: { api: "read" },
      avatarUrl: user.avatar_url ?? null,
      credentials: { token: tokens.access_token, ...(tokens.refresh_token !== undefined ? { refreshToken: tokens.refresh_token } : {}), ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}) },
    };
  }

  async refreshInstallation(providerInstallationId: string, _baseUrl: string | null, auth?: InstallationAuth): Promise<NormalizedInstallation> {
    if (auth?.token === undefined) throw new SourceControlProviderError("not_supported", "GitLab refresh requires the refresh token");
    const tokens = await this.exchange({ grant_type: "refresh_token", refresh_token: auth.token });
    return {
      providerInstallationId,
      accountId: providerInstallationId,
      accountLogin: "",
      accountType: "user",
      baseUrl: this.baseUrl === GITLAB_CLOUD ? null : this.baseUrl,
      repositorySelection: "all",
      permissions: { api: "read" },
      credentials: { token: tokens.access_token, ...(tokens.refresh_token !== undefined ? { refreshToken: tokens.refresh_token } : {}), ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}) },
    };
  }

  async listRepositories(_providerInstallationId: string, baseUrl: string | null, cursor?: string, auth?: InstallationAuth): Promise<RepositoryPage> {
    const client = this.clientFor(baseUrl, auth);
    const page = cursor !== undefined && /^\d+$/.test(cursor) ? Number(cursor) : 1;
    const perPage = 100;
    const projects = await client.Projects.all({ membership: true, per_page: perPage, page });
    const repos = projects.map(toRepository);
    return { repositories: repos, nextCursor: repos.length === perPage ? String(page + 1) : null };
  }

  async getRepository(_providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, auth?: InstallationAuth): Promise<NormalizedRepository | null> {
    try {
      const project = await this.clientFor(baseUrl, auth).Projects.show(providerRepositoryId);
      return toRepository(project);
    } catch {
      return null;
    }
  }

  async listBranches(_providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, auth?: InstallationAuth): Promise<NormalizedBranch[]> {
    try {
      const branches = await this.clientFor(baseUrl, auth).Branches.all(providerRepositoryId, { per_page: 100 });
      return branches.map((b) => ({ name: String(b.name ?? ""), commitSha: String(b.commit?.id ?? "") })).filter((b) => b.name !== "");
    } catch {
      return [];
    }
  }

  async pathExistsAtRef(_providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, path: string, ref: string, auth?: InstallationAuth): Promise<boolean> {
    try {
      await this.clientFor(baseUrl, auth).RepositoryFiles.show(providerRepositoryId, path, ref);
      return true;
    } catch {
      return false; // 404 (absent) or any error → not present
    }
  }

  async listCommits(_providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, ref: string, auth?: InstallationAuth): Promise<NormalizedCommit[]> {
    try {
      const commits = await this.clientFor(baseUrl, auth).Commits.all(providerRepositoryId, { refName: ref, perPage: 50 });
      return commits.map(toCommit);
    } catch {
      return [];
    }
  }

  async getCommit(_providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, sha: string, auth?: InstallationAuth): Promise<NormalizedCommit | null> {
    try {
      const commit = await this.clientFor(baseUrl, auth).Commits.show(providerRepositoryId, sha);
      return toCommit(commit);
    } catch {
      return null;
    }
  }

  async listPullRequests(_providerInstallationId: string, baseUrl: string | null, providerRepositoryId: string, auth?: InstallationAuth): Promise<NormalizedPullRequest[]> {
    try {
      const client = this.clientFor(baseUrl, auth);
      if (client.MergeRequests === undefined) return [];
      const mrs = await client.MergeRequests.all({ projectId: providerRepositoryId, state: "opened", per_page: 100 });
      return mrs
        .map((mr) => ({
          number: Number(mr.iid ?? 0),
          headRef: String(mr.source_branch ?? ""),
          baseRef: String(mr.target_branch ?? ""),
          headSha: String(mr.sha ?? ""),
          fork: mr.source_project_id != null && mr.target_project_id != null && mr.source_project_id !== mr.target_project_id,
          author: { id: mr.author?.id != null ? String(mr.author.id) : "", login: String(mr.author?.username ?? "") },
        }))
        .filter((pr) => pr.number > 0 && pr.headSha !== "");
    } catch {
      return [];
    }
  }

  async listOrgMembers(_providerInstallationId: string, baseUrl: string | null, accountLogin: string, auth?: InstallationAuth): Promise<NormalizedOrgMember[]> {
    try {
      const client = this.clientFor(baseUrl, auth);
      if (client.GroupMembers === undefined) return [];
      // `includeInherited` hits `/groups/:id/members/all`, returning members inherited
      // from ancestor groups — required for nested subgroups. `accountLogin` is the
      // full group path (gitbeaker URL-encodes it).
      const members = await client.GroupMembers.all(accountLogin, { includeInherited: true, per_page: 100 });
      return members
        .map((m) => ({ providerUserId: m.id != null ? String(m.id) : "", login: String(m.username ?? ""), role: toMemberRole(m.access_level) }))
        .filter((m) => m.providerUserId !== "");
    } catch {
      return [];
    }
  }

  peekInstallationRef(request: RawWebhookRequest): { providerRepositoryId: string } | null {
    try {
      const payload = JSON.parse(request.rawBody) as { project?: { id?: unknown } };
      const id = payload.project?.id;
      return id != null ? { providerRepositoryId: String(id) } : null;
    } catch {
      return null;
    }
  }

  async verifyWebhook(request: RawWebhookRequest, webhookSecret: string | undefined): Promise<VerifiedWebhook | null> {
    if (webhookSecret === undefined || webhookSecret === "") return null;
    const token = header(request.headers, "x-gitlab-token");
    if (!timingSafeEqual(token, webhookSecret)) return null;
    let payload: unknown;
    try {
      payload = JSON.parse(request.rawBody);
    } catch {
      return null;
    }
    const deliveryId = header(request.headers, "x-gitlab-event-uuid") || header(request.headers, "x-gitlab-webhook-uuid");
    return { provider: this.name, deliveryId, eventType: header(request.headers, "x-gitlab-event"), payload };
  }

  async normalizeEvent(webhook: VerifiedWebhook): Promise<SourceControlEvent | null> {
    const p = webhook.payload;
    if (p === null || typeof p !== "object") return null;
    const payload = p as Record<string, unknown>;
    const project = (payload.project ?? {}) as Record<string, unknown>;
    const user = (payload.user ?? {}) as Record<string, unknown>;
    const base: Pick<SourceControlEvent, "provider" | "installationId" | "repositoryId" | "deliveryId" | "sender" | "receivedAt"> = {
      provider: this.name,
      // GitLab webhooks don't carry the installation id; the ingest maps it from the repo.
      installationId: "",
      repositoryId: project.id != null ? String(project.id) : "",
      deliveryId: webhook.deliveryId,
      sender: { id: user.id != null ? String(user.id) : "", login: String(user.username ?? user.name ?? "") },
      receivedAt: new Date().toISOString(),
    };
    const kind = String((payload.object_kind ?? webhook.eventType) as string);

    if (kind === "push" || webhook.eventType === "Push Hook") {
      const ref = String(payload.ref ?? "");
      return { ...base, type: "push", ref, sha: String(payload.after ?? payload.checkout_sha ?? ""), headRef: shortRef(ref), fork: false };
    }
    if (kind === "tag_push" || webhook.eventType === "Tag Push Hook") {
      const ref = String(payload.ref ?? "");
      return { ...base, type: "tag", ref, sha: String(payload.after ?? payload.checkout_sha ?? ""), headRef: shortRef(ref), fork: false };
    }
    if (kind === "merge_request" || webhook.eventType === "Merge Request Hook") {
      const attrs = (payload.object_attributes ?? {}) as Record<string, unknown>;
      const changeNumber = typeof attrs.iid === "number" ? attrs.iid : undefined;
      const sourceProjectId = attrs.source_project_id;
      const targetProjectId = attrs.target_project_id;
      const fork = sourceProjectId != null && targetProjectId != null && sourceProjectId !== targetProjectId;
      return {
        ...base,
        type: "pull_request",
        action: String(attrs.action ?? ""),
        ref: changeNumber !== undefined ? `refs/merge-requests/${changeNumber}/head` : "",
        sha: String(attrs.last_commit && typeof attrs.last_commit === "object" ? (attrs.last_commit as Record<string, unknown>).id ?? "" : ""),
        headRef: String(attrs.source_branch ?? ""),
        baseRef: String(attrs.target_branch ?? ""),
        ...(changeNumber !== undefined ? { changeNumber } : {}),
        fork,
      };
    }
    return null;
  }

  async createRunStatus(input: RunStatusInput): Promise<ProviderStatusRef> {
    const client = this.clientFor(null, input.auth);
    const context = input.context ?? "flowwright";
    await client.CommitStatuses.add(input.repositoryId, input.sha, toGitLabState(input.status), {
      name: context,
      ...(input.description !== undefined ? { description: input.description.slice(0, 140) } : {}),
      ...(input.detailsUrl != null ? { target_url: input.detailsUrl } : {}),
    });
    return { provider: this.name, installationId: input.installationId, repositoryId: input.repositoryId, sha: input.sha, ref: context };
  }

  async updateRunStatus(ref: ProviderStatusRef, input: RunStatusUpdate): Promise<void> {
    // Handled by re-adding a status (GitLab supersedes by name/sha).
    throw new SourceControlProviderError("not_supported", `use createRunStatus (ref ${ref.ref})`);
  }

  async createCheckoutCredential(input: CheckoutCredentialInput): Promise<TemporaryCredential> {
    if (input.auth?.token === undefined) throw new SourceControlProviderError("not_supported", "GitLab checkout requires an access token");
    // The OAuth access token clones over https as `oauth2:<token>@host`.
    return { token: input.auth.token, expiresAt: 0, username: "oauth2" };
  }

  async revokeInstallation(_providerInstallationId: string, _baseUrl: string | null, auth?: InstallationAuth): Promise<void> {
    if (auth?.token === undefined) return;
    try {
      await this.fetchImpl(`${this.baseUrl}/oauth/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, token: auth.token }).toString(),
      });
    } catch {
      /* best-effort */
    }
  }

  // ── internals ──
  private clientFor(baseUrl: string | null, auth?: InstallationAuth): GitLabClient {
    if (auth?.token === undefined) throw new SourceControlProviderError("not_supported", "GitLab API call requires an access token");
    return this.makeClient(baseUrl ?? this.baseUrl, auth.token);
  }

  private async exchange(params: Record<string, string>): Promise<{ access_token: string; refresh_token?: string; expiresAt?: number }> {
    const body = new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, ...params });
    const res = await this.fetchImpl(`${this.baseUrl}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
    if (!res.ok) throw new SourceControlProviderError("provider_unavailable", `GitLab OAuth token exchange failed (${res.status})`);
    const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number; created_at?: number };
    const expiresAt = data.expires_in !== undefined ? Date.now() + data.expires_in * 1000 : undefined;
    return { access_token: data.access_token, ...(data.refresh_token !== undefined ? { refresh_token: data.refresh_token } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) };
  }

  private async getJson<T>(path: string, token: string): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new SourceControlProviderError("provider_unavailable", `GitLab GET ${path} failed (${res.status})`);
    return (await res.json()) as T;
  }
}

export function buildGitLabProvider(config: GitLabProviderConfig): GitLabProvider {
  return new GitLabProvider(config);
}

/** Validate + normalize a GitLab base URL: absolute http(s), no cloud metadata host. */
function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SourceControlProviderError("provider_unavailable", `invalid GitLab base URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new SourceControlProviderError("provider_unavailable", `GitLab base URL must be http(s): ${value}`);
  if (url.hostname === METADATA_HOST) throw new SourceControlProviderError("provider_unavailable", "GitLab base URL points at a cloud metadata endpoint");
  return url.toString().replace(/\/$/, "");
}

/** Map a GitLab access level to a provider-neutral member role. */
function toMemberRole(accessLevel: number | undefined): "admin" | "member" | "guest" {
  const level = accessLevel ?? 0;
  if (level >= 40) return "admin"; // owner (50) / maintainer (40)
  if (level >= 20) return "member"; // developer (30) / reporter (20)
  return "guest"; // guest (10) / none
}

function toGitLabState(status: string): string {
  switch (status) {
    case "succeeded":
    case "skipped":
      return "success";
    case "failed":
    case "timed_out":
      return "failed";
    case "cancelled":
      return "canceled";
    default:
      return "running";
  }
}

function toCommit(c: GitLabCommit): NormalizedCommit {
  const message = String(c.title ?? c.message ?? "").split("\n", 1)[0]?.trim() ?? "";
  const authoredAt = c.authored_date !== undefined ? Date.parse(c.authored_date) : null;
  return {
    sha: String(c.id ?? ""),
    message,
    authorName: c.author_name ?? null,
    authorEmail: c.author_email ?? null,
    authoredAt: authoredAt !== null && !Number.isNaN(authoredAt) ? authoredAt : null,
  };
}

function toRepository(p: GitLabProject): NormalizedRepository {
  const fullName = p.path_with_namespace ?? String(p.id);
  const owner = p.namespace?.full_path ?? p.namespace?.path ?? fullName.split("/")[0] ?? "";
  return {
    providerRepositoryId: String(p.id),
    owner,
    name: p.name ?? fullName.split("/").pop() ?? "",
    fullName,
    cloneUrl: p.http_url_to_repo ?? "",
    webUrl: p.web_url ?? "",
    defaultBranch: p.default_branch ?? null,
    visibility: p.visibility ?? null,
    archived: p.archived === true,
    metadata: {},
  };
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string {
  const v = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? "";
  return v ?? "";
}

function shortRef(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

/** Length-checked constant-time string compare (GitLab token is a shared secret). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
