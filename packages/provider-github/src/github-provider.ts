/**
 * GitHub App source-control provider.
 *
 * The one place a GitHub SDK is allowed: this adapter translates the GitHub REST
 * API + GitHub App auth into the provider-neutral `SourceControlProvider`
 * contract from `@flowwright/control-plane`. Core services never see Octokit or a
 * GitHub payload type.
 *
 * Auth is handled by `@octokit/app`: `app.octokit` is authenticated as the App
 * (JWT) — used to read installations and mint installation tokens — and
 * `app.getInstallationOctokit(id)` yields a per-installation client with an
 * auto-refreshed installation token for repository reads.
 *
 * A custom `@octokit/core` constructor (with an injectable `fetch`) is passed to
 * the App so tests run fully offline.
 */
import { App } from "@octokit/app";
import { Octokit } from "@octokit/core";
import {
  SourceControlProviderError,
  type CheckOutput,
  type CheckRunInput,
  type CheckRunRef,
  type CheckRunUpdate,
  type CheckoutCredentialInput,
  type InstallationCallback,
  type NormalizedInstallation,
  type NormalizedBranch,
  type NormalizedCommit,
  type NormalizedOrgMember,
  type NormalizedPullRequest,
  type NormalizedRepository,
  type ProviderCapabilities,
  type ProviderUserIdentity,
  type ProviderStatusRef,
  type RawWebhookRequest,
  type RepositoryPage,
  type RunStatusInput,
  type RunStatusUpdate,
  type SourceControlEvent,
  type SourceControlProvider,
  type TemporaryCredential,
  type VerifiedWebhook,
} from "@flowwright/control-plane";

export interface GitHubAppProviderConfig {
  appId: string;
  /** The App's URL handle, for the browser install redirect. */
  appSlug: string;
  /** PEM-encoded App private key (resolved from a secret ref at boot). */
  privateKey: string;
  /** Webhook signing secret (used in). */
  webhookSecret: string;
  clientId?: string;
  clientSecret?: string;
  /** OAuth callback URL for the user account-link flow (must be registered on the App). */
  accountRedirectUri?: string;
  /** GitHub Enterprise Server API base (e.g. `https://ghe.example.com/api/v3`);
   * absent → github.com. */
  baseUrl?: string;
  /** Injectable fetch (tests run offline); defaults to global fetch. */
  fetch?: typeof fetch;
}

/** GitHub App installations page host (not the API host). */
const GITHUB_WEB = "https://github.com";

export class GitHubAppProvider implements SourceControlProvider {
  readonly name = "github";
  readonly displayName = "GitHub";
  private readonly app: App;
  private readonly appSlug: string;
  private readonly baseUrl: string | undefined;
  /** Web host for the install redirect: github.com, or the GHE web origin. */
  private readonly webBase: string;
  /** OAuth client id, for the user account-link authorize redirect. */
  private readonly clientId: string | undefined;
  private readonly accountRedirectUri: string | undefined;

  constructor(config: GitHubAppProviderConfig) {
    this.appSlug = config.appSlug;
    this.baseUrl = config.baseUrl;
    this.clientId = config.clientId;
    this.accountRedirectUri = config.accountRedirectUri;
    this.webBase = config.baseUrl ? new URL(config.baseUrl).origin : GITHUB_WEB;
    const OctokitWithDefaults = Octokit.defaults({
      ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
      ...(config.fetch !== undefined ? { request: { fetch: config.fetch } } : {}),
    });
    this.app = new App({
      appId: config.appId,
      privateKey: config.privateKey,
      ...(config.webhookSecret ? { webhooks: { secret: config.webhookSecret } } : {}),
      ...(config.clientId !== undefined && config.clientSecret !== undefined ? { oauth: { clientId: config.clientId, clientSecret: config.clientSecret } } : {}),
      Octokit: OctokitWithDefaults,
    });
  }

  capabilities(): ProviderCapabilities {
    return { commitStatus: true, richChecks: true, pullRequestComments: true, repositoryDiscovery: true, fileDiscovery: true, pullRequestDiscovery: true, memberDiscovery: true };
  }

  private toInstallation(data: Record<string, unknown>): NormalizedInstallation {
    const account = (data.account ?? {}) as Record<string, unknown>;
    return {
      providerInstallationId: String(data.id),
      accountId: String(account.id ?? ""),
      accountLogin: String(account.login ?? account.slug ?? ""),
      accountType: String(account.type ?? "Organization").toLowerCase(),
      baseUrl: this.baseUrl ?? null,
      repositorySelection: String(data.repository_selection ?? "selected"),
      permissions: normalizePermissions(data.permissions),
      // A suspended App installation reports `suspended_at` (health).
      state: data.suspended_at != null ? "suspended" : "active",
      avatarUrl: typeof account.avatar_url === "string" ? account.avatar_url : null,
    };
  }

  async completeInstallation(input: InstallationCallback): Promise<NormalizedInstallation> {
    return this.getInstallation(input.providerInstallationId);
  }

  async refreshInstallation(providerInstallationId: string, _baseUrl: string | null): Promise<NormalizedInstallation> {
    return this.getInstallation(providerInstallationId);
  }

  /** Prove appId + privateKey (and GHE baseUrl) authenticate, with no installation:
   * `GET /app` is JWT-signed as the App itself (admin "test connection"). */
  async verifyAppCredentials(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const res = await this.app.octokit.request("GET /app");
      const slug = (res.data as Record<string, unknown> | undefined)?.slug;
      return { ok: true, ...(typeof slug === "string" ? { detail: `authenticated as ${slug}` } : {}) };
    } catch (e) {
      // Status-only detail — never echo the payload (which would carry the JWT/key).
      const status = (e as { status?: number } | undefined)?.status;
      return { ok: false, detail: typeof status === "number" ? `HTTP ${status}` : "authentication failed" };
    }
  }

  private async getInstallation(providerInstallationId: string): Promise<NormalizedInstallation> {
    const res = await this.app.octokit.request("GET /app/installations/{installation_id}", { installation_id: numericId(providerInstallationId) });
    return this.toInstallation(res.data as unknown as Record<string, unknown>);
  }

  async listRepositories(providerInstallationId: string, _baseUrl: string | null, cursor?: string): Promise<RepositoryPage> {
    const octokit = await this.app.getInstallationOctokit(numericId(providerInstallationId));
    const page = cursor !== undefined && /^\d+$/.test(cursor) ? Number(cursor) : 1;
    const perPage = 100;
    const res = await octokit.request("GET /installation/repositories", { per_page: perPage, page });
    const repos = (res.data.repositories ?? []).map((r) => toRepository(r as unknown as Record<string, unknown>));
    const nextCursor = repos.length === perPage ? String(page + 1) : null;
    return { repositories: repos, nextCursor };
  }

  async getRepository(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string): Promise<NormalizedRepository | null> {
    const octokit = await this.app.getInstallationOctokit(numericId(providerInstallationId));
    try {
      const res = await octokit.request("GET /repositories/{repository_id}" as "GET /repositories/{repository_id}", { repository_id: numericId(providerRepositoryId) } as { repository_id: number });
      return toRepository(res.data as unknown as Record<string, unknown>);
    } catch {
      return null;
    }
  }

  async listBranches(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string): Promise<NormalizedBranch[]> {
    const octokit = await this.app.getInstallationOctokit(numericId(providerInstallationId));
    const { owner, repo } = await this.resolveOwnerRepoById(octokit, providerRepositoryId);
    try {
      const res = await octokit.request("GET /repos/{owner}/{repo}/branches", { owner, repo, per_page: 100 });
      return (res.data as Array<{ name?: unknown; commit?: { sha?: unknown } }>).map((b) => ({ name: String(b.name ?? ""), commitSha: String(b.commit?.sha ?? "") })).filter((b) => b.name !== "");
    } catch {
      return [];
    }
  }

  async pathExistsAtRef(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string, path: string, ref: string): Promise<boolean> {
    const octokit = await this.app.getInstallationOctokit(numericId(providerInstallationId));
    const { owner, repo } = await this.resolveOwnerRepoById(octokit, providerRepositoryId);
    try {
      await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", { owner, repo, path, ref });
      return true;
    } catch {
      return false; // 404 (absent) or any error → treat as not present
    }
  }

  async listCommits(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string, ref: string): Promise<NormalizedCommit[]> {
    const octokit = await this.app.getInstallationOctokit(numericId(providerInstallationId));
    const { owner, repo } = await this.resolveOwnerRepoById(octokit, providerRepositoryId);
    try {
      const res = await octokit.request("GET /repos/{owner}/{repo}/commits", { owner, repo, sha: ref, per_page: 50 });
      return (res.data as Array<Record<string, unknown>>).map(toCommit);
    } catch {
      return [];
    }
  }

  async getCommit(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string, sha: string): Promise<NormalizedCommit | null> {
    const octokit = await this.app.getInstallationOctokit(numericId(providerInstallationId));
    const { owner, repo } = await this.resolveOwnerRepoById(octokit, providerRepositoryId);
    try {
      const res = await octokit.request("GET /repos/{owner}/{repo}/commits/{ref}", { owner, repo, ref: sha });
      return toCommit(res.data as unknown as Record<string, unknown>);
    } catch {
      return null;
    }
  }

  async listPullRequests(providerInstallationId: string, _baseUrl: string | null, providerRepositoryId: string): Promise<NormalizedPullRequest[]> {
    const octokit = await this.app.getInstallationOctokit(numericId(providerInstallationId));
    const { owner, repo } = await this.resolveOwnerRepoById(octokit, providerRepositoryId);
    try {
      const res = await octokit.request("GET /repos/{owner}/{repo}/pulls", { owner, repo, state: "open", per_page: 100 });
      return (res.data as Array<Record<string, unknown>>).map((pr) => {
        const head = (pr.head ?? {}) as Record<string, unknown>;
        const baseBranch = (pr.base ?? {}) as Record<string, unknown>;
        const headRepo = (head.repo ?? {}) as Record<string, unknown>;
        const baseRepo = (baseBranch.repo ?? {}) as Record<string, unknown>;
        const user = (pr.user ?? {}) as Record<string, unknown>;
        return {
          number: Number(pr.number ?? 0),
          headRef: String(head.ref ?? ""),
          baseRef: String(baseBranch.ref ?? ""),
          headSha: String(head.sha ?? ""),
          fork: headRepo.full_name != null && baseRepo.full_name != null && headRepo.full_name !== baseRepo.full_name,
          author: { id: user.id != null ? String(user.id) : "", login: String(user.login ?? "") },
        };
      }).filter((pr) => pr.number > 0 && pr.headSha !== "");
    } catch {
      return [];
    }
  }

  async listOrgMembers(providerInstallationId: string, _baseUrl: string | null, accountLogin: string): Promise<NormalizedOrgMember[]> {
    const octokit = await this.app.getInstallationOctokit(numericId(providerInstallationId));
    // Two calls, no per-user fan-out: all members default to `member`, then the
    // admin-role list promotes admins.
    const members = new Map<string, NormalizedOrgMember>();
    const collect = async (role: "admin" | "member"): Promise<void> => {
      for (let page = 1; page <= 20; page++) {
        const res = await octokit.request("GET /orgs/{org}/members", { org: accountLogin, per_page: 100, page, ...(role === "admin" ? { role: "admin" } : {}) });
        const rows = res.data as Array<{ id?: unknown; login?: unknown }>;
        for (const m of rows) {
          const providerUserId = m.id != null ? String(m.id) : "";
          if (providerUserId === "") continue;
          members.set(providerUserId, { providerUserId, login: String(m.login ?? ""), role });
        }
        if (rows.length < 100) break;
      }
    };
    try {
      await collect("member");
      await collect("admin");
    } catch {
      /* insufficient org-members permission or transient error → return what we have */
    }
    return [...members.values()];
  }

  /** Exchange a user-OAuth code for the acting user's GitHub identity. The
   * user-to-server token is used only to read `GET /user` and never persisted. */
  async exchangeUserOAuth(code: string): Promise<ProviderUserIdentity> {
    const octokit = await this.app.oauth.getUserOctokit({ code });
    const res = await octokit.request("GET /user");
    const data = res.data as { id?: unknown; login?: unknown };
    return { providerUserId: data.id != null ? String(data.id) : "", login: String(data.login ?? "") };
  }

  accountLinkUrl(state: string): string | null {
    if (this.clientId === undefined) return null;
    const redirect = this.accountRedirectUri !== undefined ? `&redirect_uri=${encodeURIComponent(this.accountRedirectUri)}` : "";
    return `${this.webBase}/login/oauth/authorize?client_id=${encodeURIComponent(this.clientId)}${redirect}&state=${encodeURIComponent(state)}`;
  }

  /** Resolve `{owner, repo}` from a numeric repository id via `GET /repositories/{id}`. */
  private async resolveOwnerRepoById(octokit: Awaited<ReturnType<App["getInstallationOctokit"]>>, repositoryId: string): Promise<{ owner: string; repo: string }> {
    const res = await octokit.request("GET /repositories/{repository_id}" as "GET /repositories/{repository_id}", { repository_id: numericId(repositoryId) } as { repository_id: number });
    const [owner, repo] = String((res.data as { full_name?: unknown }).full_name ?? "").split("/", 2) as [string, string];
    return { owner: owner ?? "", repo: repo ?? "" };
  }

  async createCheckoutCredential(input: CheckoutCredentialInput): Promise<TemporaryCredential> {
    // Mint an installation token scoped to the one repository, read-only contents.
    const res = await this.app.octokit.request("POST /app/installations/{installation_id}/access_tokens", {
      installation_id: numericId(input.installationId),
      repository_ids: [numericId(input.repositoryId)],
      permissions: { contents: "read", metadata: "read" },
    });
    const data = res.data as unknown as { token: string; expires_at: string };
    return { token: data.token, expiresAt: Date.parse(data.expires_at), username: "x-access-token" };
  }

  async revokeInstallation(providerInstallationId: string, _baseUrl: string | null): Promise<void> {
    // Best-effort: uninstall the app for this installation.
    try {
      await this.app.octokit.request("DELETE /app/installations/{installation_id}", { installation_id: numericId(providerInstallationId) });
    } catch {
      /* provider may 404 if already removed; local references are cleared regardless */
    }
  }

  installUrl(state: string): string {
    return `${this.webBase}/apps/${encodeURIComponent(this.appSlug)}/installations/new?state=${encodeURIComponent(state)}`;
  }

  // ──: webhook verification + normalization ──
  async verifyWebhook(request: RawWebhookRequest, _webhookSecret: string | undefined): Promise<VerifiedWebhook | null> {
    const signature = header(request.headers, "x-hub-signature-256");
    const deliveryId = header(request.headers, "x-github-delivery");
    const eventType = header(request.headers, "x-github-event");
    if (signature === "" || eventType === "") return null;
    // Verify the HMAC over the exact raw bytes BEFORE parsing (secret already
    // wired into `this.app.webhooks` at construction).
    let valid = false;
    try {
      valid = await this.app.webhooks.verify(request.rawBody, signature);
    } catch {
      valid = false;
    }
    if (!valid) return null;
    let payload: unknown;
    try {
      payload = JSON.parse(request.rawBody);
    } catch {
      return null;
    }
    return { provider: this.name, deliveryId, eventType, payload };
  }

  async normalizeEvent(webhook: VerifiedWebhook): Promise<SourceControlEvent | null> {
    const p = webhook.payload;
    if (p === null || typeof p !== "object") return null;
    const payload = p as Record<string, unknown>;
    const repository = (payload.repository ?? {}) as Record<string, unknown>;
    const installation = (payload.installation ?? {}) as Record<string, unknown>;
    const senderRaw = (payload.sender ?? {}) as Record<string, unknown>;
    const base: Pick<SourceControlEvent, "provider" | "installationId" | "repositoryId" | "deliveryId" | "sender" | "receivedAt"> = {
      provider: this.name,
      installationId: installation.id != null ? String(installation.id) : "",
      repositoryId: repository.id != null ? String(repository.id) : "",
      deliveryId: webhook.deliveryId,
      sender: { id: senderRaw.id != null ? String(senderRaw.id) : "", login: String(senderRaw.login ?? "") },
      receivedAt: new Date().toISOString(),
    };

    if (webhook.eventType === "push") {
      const ref = String(payload.ref ?? "");
      const sha = String(payload.after ?? "");
      const isTag = ref.startsWith("refs/tags/");
      return { ...base, type: isTag ? "tag" : "push", ref, sha, headRef: shortRef(ref), fork: false };
    }

    if (webhook.eventType === "pull_request") {
      const pr = (payload.pull_request ?? {}) as Record<string, unknown>;
      const head = (pr.head ?? {}) as Record<string, unknown>;
      const baseBranch = (pr.base ?? {}) as Record<string, unknown>;
      const headRepo = (head.repo ?? {}) as Record<string, unknown>;
      const baseRepo = (baseBranch.repo ?? {}) as Record<string, unknown>;
      const changeNumber = typeof payload.number === "number" ? payload.number : undefined;
      const fork = headRepo.fork === true || (headRepo.full_name != null && baseRepo.full_name != null && headRepo.full_name !== baseRepo.full_name);
      return {
        ...base,
        type: "pull_request",
        action: String(payload.action ?? ""),
        ref: changeNumber !== undefined ? `refs/pull/${changeNumber}/head` : "",
        sha: String(head.sha ?? ""),
        headRef: String(head.ref ?? ""),
        headSha: String(head.sha ?? ""),
        baseRef: String(baseBranch.ref ?? ""),
        baseSha: String(baseBranch.sha ?? ""),
        ...(changeNumber !== undefined ? { changeNumber } : {}),
        fork,
      };
    }

    // Unsupported event → acknowledged and ignored.
    return null;
  }

  // ──: commit-status reporting ──
  async createRunStatus(input: RunStatusInput): Promise<ProviderStatusRef> {
    const octokit = await this.app.getInstallationOctokit(numericId(input.installationId));
    const { owner, repo } = await this.resolveOwnerRepo(octokit, input);
    const context = input.context ?? "flowwright";
    await octokit.request("POST /repos/{owner}/{repo}/statuses/{sha}", {
      owner,
      repo,
      sha: input.sha,
      state: toCommitStatusState(input.status),
      context,
      ...(input.description !== undefined ? { description: input.description.slice(0, 140) } : {}),
      ...(input.detailsUrl != null ? { target_url: input.detailsUrl } : {}),
    });
    return { provider: this.name, installationId: input.installationId, repositoryId: input.repositoryId, sha: input.sha, ref: context };
  }

  async updateRunStatus(ref: ProviderStatusRef, input: RunStatusUpdate): Promise<void> {
    // Commit statuses supersede by (repo, sha, context) — re-post to update.
    await this.createRunStatus({ installationId: ref.installationId, repositoryId: ref.repositoryId, sha: ref.sha, status: input.status, context: ref.ref, ...(input.description !== undefined ? { description: input.description } : {}), ...(input.detailsUrl !== undefined ? { detailsUrl: input.detailsUrl } : {}) });
  }

  // ──: rich check runs (Checks API) ──
  async createCheckRun(input: CheckRunInput): Promise<CheckRunRef> {
    const octokit = await this.app.getInstallationOctokit(numericId(input.installationId));
    const { owner, repo } = await this.resolveOwnerRepo(octokit, input);
    const s = toCheckStatus(input.status);
    const output = toCheckOutput(input.output);
    const res = await octokit.request("POST /repos/{owner}/{repo}/check-runs", {
      owner,
      repo,
      name: input.name,
      head_sha: input.sha,
      status: s.status,
      ...(s.conclusion !== undefined ? { conclusion: s.conclusion } : {}),
      ...(input.detailsUrl != null ? { details_url: input.detailsUrl } : {}),
      ...(output !== undefined ? { output } : {}),
    });
    return { provider: this.name, installationId: input.installationId, repositoryId: input.repositoryId, sha: input.sha, checkRunId: String((res.data as { id: number }).id) };
  }

  async updateCheckRun(ref: CheckRunRef, input: CheckRunUpdate): Promise<void> {
    const octokit = await this.app.getInstallationOctokit(numericId(ref.installationId));
    const { owner, repo } = await this.resolveOwnerRepo(octokit, { repositoryId: ref.repositoryId });
    const s = toCheckStatus(input.status);
    const output = toCheckOutput(input.output);
    await octokit.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
      owner,
      repo,
      check_run_id: Number(ref.checkRunId),
      status: s.status,
      ...(s.conclusion !== undefined ? { conclusion: s.conclusion } : {}),
      ...(input.detailsUrl != null ? { details_url: input.detailsUrl } : {}),
      ...(output !== undefined ? { output } : {}),
    });
  }

  /** Resolve `{owner, repo}` from the `owner/name` hint, else `GET /repositories/{id}`. */
  private async resolveOwnerRepo(octokit: Awaited<ReturnType<App["getInstallationOctokit"]>>, input: { repositoryFullName?: string; repositoryId: string }): Promise<{ owner: string; repo: string }> {
    if (input.repositoryFullName !== undefined && input.repositoryFullName.includes("/")) {
      const [owner, repo] = input.repositoryFullName.split("/", 2) as [string, string];
      return { owner, repo };
    }
    const res = await octokit.request("GET /repositories/{repository_id}" as "GET /repositories/{repository_id}", { repository_id: numericId(input.repositoryId) } as { repository_id: number });
    const fullName = String((res.data as { full_name?: unknown }).full_name ?? "");
    const [owner, repo] = fullName.split("/", 2) as [string, string];
    return { owner: owner ?? "", repo: repo ?? "" };
  }
}

/** Build a GitHub App provider from resolved config. */
export function buildGitHubProvider(config: GitHubAppProviderConfig): GitHubAppProvider {
  return new GitHubAppProvider(config);
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string {
  const v = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? "";
  return v ?? "";
}

function shortRef(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

type CheckStatus = "queued" | "in_progress" | "completed";
type CheckConclusion = "success" | "failure" | "cancelled" | "skipped" | "timed_out" | "neutral";

/** Map a provider-neutral run status to a GitHub check-run status + conclusion. */
function toCheckStatus(status: string): { status: CheckStatus; conclusion?: CheckConclusion } {
  switch (status) {
    case "queued":
      return { status: "queued" };
    case "running":
      return { status: "in_progress" };
    case "succeeded":
      return { status: "completed", conclusion: "success" };
    case "failed":
      return { status: "completed", conclusion: "failure" };
    case "timed_out":
      return { status: "completed", conclusion: "timed_out" };
    case "cancelled":
      return { status: "completed", conclusion: "cancelled" };
    case "skipped":
      return { status: "completed", conclusion: "skipped" };
    default:
      return { status: "in_progress" };
  }
}

/** Map the neutral check output to the GitHub payload shape, clamped to API limits. */
function toCheckOutput(output: CheckOutput | undefined): { title: string; summary: string; text?: string; annotations?: Array<{ path: string; start_line: number; end_line: number; annotation_level: "failure" | "warning" | "notice"; message: string; title?: string }> } | undefined {
  if (output === undefined) return undefined;
  const annotations = (output.annotations ?? []).slice(0, 50).map((a) => ({
    path: a.path,
    start_line: a.startLine,
    end_line: a.endLine,
    annotation_level: a.level,
    message: a.message.slice(0, 64000),
    ...(a.title !== undefined ? { title: a.title.slice(0, 255) } : {}),
  }));
  return {
    title: output.title.slice(0, 255),
    summary: output.summary.slice(0, 65535),
    ...(output.text !== undefined ? { text: output.text.slice(0, 65535) } : {}),
    ...(annotations.length > 0 ? { annotations } : {}),
  };
}

/** Map a provider-neutral run status to a GitHub commit-status state. */
function toCommitStatusState(status: string): "pending" | "success" | "failure" | "error" {
  switch (status) {
    case "queued":
    case "running":
      return "pending";
    case "succeeded":
    case "skipped":
      return "success";
    case "failed":
    case "timed_out":
      return "failure";
    case "cancelled":
    default:
      return "error";
  }
}

function numericId(id: string): number {
  const n = Number(id);
  if (!Number.isInteger(n)) throw new SourceControlProviderError("provider_unavailable", `invalid GitHub numeric id: ${id}`);
  return n;
}

function normalizePermissions(perms: unknown): Record<string, string> {
  if (perms === null || typeof perms !== "object") return {};
  return Object.fromEntries(Object.entries(perms as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
}

function toCommit(c: Record<string, unknown>): NormalizedCommit {
  const commit = (c.commit ?? {}) as Record<string, unknown>;
  const author = (commit.author ?? {}) as Record<string, unknown>;
  const message = String(commit.message ?? "").split("\n", 1)[0]?.trim() ?? "";
  const authoredAt = typeof author.date === "string" ? Date.parse(author.date) : null;
  return {
    sha: String(c.sha ?? ""),
    message,
    authorName: typeof author.name === "string" ? author.name : null,
    authorEmail: typeof author.email === "string" ? author.email : null,
    authoredAt: authoredAt !== null && !Number.isNaN(authoredAt) ? authoredAt : null,
  };
}

function toRepository(r: Record<string, unknown>): NormalizedRepository {
  const owner = (r.owner ?? {}) as Record<string, unknown>;
  return {
    providerRepositoryId: String(r.id),
    owner: String(owner.login ?? ""),
    name: String(r.name ?? ""),
    fullName: String(r.full_name ?? ""),
    cloneUrl: String(r.clone_url ?? ""),
    webUrl: String(r.html_url ?? ""),
    defaultBranch: r.default_branch != null ? String(r.default_branch) : null,
    visibility: r.visibility != null ? String(r.visibility) : r.private === true ? "private" : r.private === false ? "public" : null,
    archived: r.archived === true,
    metadata: {},
  };
}
