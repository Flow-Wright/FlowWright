/**
 * GitLab adapter tests. Fully offline: OAuth token endpoints use a stub
 * fetch; REST resource calls use an injected fake `@gitbeaker` client. Covers OAuth
 * exchange/refresh, repo listing, push/tag/MR normalization (+ fork), commit-status
 * mapping, and `X-Gitlab-Token` verification.
 */
import { describe, it, expect } from "vitest";
import { GitLabProvider, type GitLabClient } from "../src/gitlab-provider.js";

interface Call {
  url: string;
  method: string;
  body?: unknown;
}

function stubFetch(routes: Array<{ test: (u: URL) => boolean; body: unknown; status?: number }>, calls: Call[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    calls.push({ url: url.pathname, method: (init?.method ?? "GET").toUpperCase(), body: typeof init?.body === "string" ? init.body : undefined });
    const route = routes.find((r) => r.test(url));
    if (route === undefined) return new Response(JSON.stringify({ error: "not stubbed" }), { status: 404 });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

function fakeClient(record: { statuses: unknown[] }): GitLabClient {
  return {
    Projects: {
      all: async () => [
        { id: 100, name: "api", path_with_namespace: "acme/api", http_url_to_repo: "https://gitlab.com/acme/api.git", web_url: "https://gitlab.com/acme/api", default_branch: "main", visibility: "private", archived: false, namespace: { full_path: "acme" } },
      ],
      show: async (id) => ({ id: Number(id), name: "api", path_with_namespace: "acme/api", http_url_to_repo: "u", web_url: "w", default_branch: "main", visibility: "private", archived: false, namespace: { full_path: "acme" } }),
    },
    CommitStatuses: {
      add: async (projectId, sha, state, opts) => {
        record.statuses.push({ projectId, sha, state, opts });
        return {};
      },
    },
    Branches: {
      all: async () => [{ name: "main", commit: { id: "s1" } }, { name: "dev", commit: { id: "s2" } }],
    },
    Commits: {
      all: async (_projectId, options) => (options?.refName === "main" ? [{ id: "c1", title: "Fix bug", author_name: "Ada", author_email: "ada@example.com", authored_date: "2026-07-01T00:00:00Z" }] : []),
      show: async (_projectId, sha) => {
        if (sha === "c1") return { id: "c1", title: "Fix bug", author_name: "Ada", author_email: "ada@example.com", authored_date: "2026-07-01T00:00:00Z" };
        throw new Error("404 not found");
      },
    },
    RepositoryFiles: {
      show: async (_projectId, filePath, ref) => {
        if (ref === "main" && filePath === "pipeline.ts") return { file_path: filePath };
        throw new Error("404 not found");
      },
    },
  };
}

function makeProvider(opts: { fetch?: typeof fetch; record?: { statuses: unknown[] } } = {}): GitLabProvider {
  return new GitLabProvider({
    clientId: "cid",
    clientSecret: "csec",
    redirectUri: "https://fw.test/api/providers/gitlab/callback",
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
    clientFactory: () => fakeClient(opts.record ?? { statuses: [] }),
  });
}

describe("GitLabProvider", () => {
  it("builds an OAuth authorize URL with the state", () => {
    const url = makeProvider().installUrl("st8");
    expect(url).toContain("https://gitlab.com/oauth/authorize?");
    expect(url).toContain("state=st8");
    expect(url).toContain("client_id=cid");
  });

  it("completes an installation via OAuth code exchange", async () => {
    const calls: Call[] = [];
    const fetchStub = stubFetch(
      [
        { test: (u) => u.pathname === "/oauth/token", body: { access_token: "at", refresh_token: "rt", expires_in: 7200 } },
        { test: (u) => u.pathname === "/api/v4/user", body: { id: 55, username: "dev" } },
      ],
      calls,
    );
    const inst = await makeProvider({ fetch: fetchStub }).completeInstallation({ providerInstallationId: "", code: "abc" });
    expect(inst).toMatchObject({ providerInstallationId: "55", accountLogin: "dev", accountType: "user" });
    expect(inst.credentials).toMatchObject({ token: "at", refreshToken: "rt" });
    expect(inst.credentials?.expiresAt).toBeGreaterThan(Date.now());
    expect(calls.some((c) => c.url === "/oauth/token" && c.method === "POST")).toBe(true);
  });

  it("refreshes an access token", async () => {
    const calls: Call[] = [];
    const fetchStub = stubFetch([{ test: (u) => u.pathname === "/oauth/token", body: { access_token: "at2", refresh_token: "rt2", expires_in: 7200 } }], calls);
    const refreshed = await makeProvider({ fetch: fetchStub }).refreshInstallation("55", null, { token: "rt" });
    expect(refreshed.credentials).toMatchObject({ token: "at2", refreshToken: "rt2" });
  });

  it("lists branches and detects a file at a ref (multibranch auto-onboarding)", async () => {
    const provider = makeProvider();
    expect(await provider.listBranches("55", null, "100", { token: "at" })).toEqual([{ name: "main", commitSha: "s1" }, { name: "dev", commitSha: "s2" }]);
    expect(await provider.pathExistsAtRef("55", null, "100", "pipeline.ts", "main", { token: "at" })).toBe(true);
    expect(await provider.pathExistsAtRef("55", null, "100", "pipeline.ts", "dev", { token: "at" })).toBe(false);
  });

  it("lists commits on a ref and fetches a single commit by sha", async () => {
    const provider = makeProvider();
    const commits = await provider.listCommits!("55", null, "100", "main", { token: "at" });
    expect(commits).toEqual([{ sha: "c1", message: "Fix bug", authorName: "Ada", authorEmail: "ada@example.com", authoredAt: Date.parse("2026-07-01T00:00:00Z") }]);
    const commit = await provider.getCommit!("55", null, "100", "c1", { token: "at" });
    expect(commit).toEqual({ sha: "c1", message: "Fix bug", authorName: "Ada", authorEmail: "ada@example.com", authoredAt: Date.parse("2026-07-01T00:00:00Z") });
    expect(await provider.getCommit!("55", null, "100", "missing", { token: "at" })).toBeNull();
  });

  it("lists repositories via the injected client", async () => {
    const page = await makeProvider().listRepositories("55", null, undefined, { token: "at" });
    expect(page.repositories[0]).toMatchObject({ providerRepositoryId: "100", fullName: "acme/api", owner: "acme", cloneUrl: "https://gitlab.com/acme/api.git", defaultBranch: "main" });
  });

  it("verifies a webhook by X-Gitlab-Token and rejects a mismatch", async () => {
    const p = makeProvider();
    const req = (token: string) => ({ headers: { "x-gitlab-token": token, "x-gitlab-event": "Push Hook", "x-gitlab-event-uuid": "d1" }, rawBody: JSON.stringify({ object_kind: "push", ref: "refs/heads/main", after: "sha", project: { id: 100 } }) });
    expect(await p.verifyWebhook(req("secret"), "secret")).not.toBeNull();
    expect(await p.verifyWebhook(req("wrong"), "secret")).toBeNull();
    expect(await p.verifyWebhook(req("secret"), undefined)).toBeNull();
  });

  it("normalizes push, tag, and merge-request events (fork detection)", async () => {
    const p = makeProvider();
    const push = await p.normalizeEvent({ provider: "gitlab", deliveryId: "d", eventType: "Push Hook", payload: { object_kind: "push", ref: "refs/heads/main", after: "sha1", project: { id: 100 }, user: { id: 5, username: "dev" } } });
    expect(push).toMatchObject({ type: "push", ref: "refs/heads/main", sha: "sha1", headRef: "main", repositoryId: "100", fork: false });

    const tag = await p.normalizeEvent({ provider: "gitlab", deliveryId: "d", eventType: "Tag Push Hook", payload: { object_kind: "tag_push", ref: "refs/tags/v1", after: "sha2", project: { id: 100 } } });
    expect(tag).toMatchObject({ type: "tag", headRef: "v1", sha: "sha2" });

    const mr = await p.normalizeEvent({ provider: "gitlab", deliveryId: "d", eventType: "Merge Request Hook", payload: { object_kind: "merge_request", project: { id: 100 }, object_attributes: { iid: 7, action: "open", source_branch: "feat", target_branch: "main", source_project_id: 200, target_project_id: 100, last_commit: { id: "shaMR" } } } });
    expect(mr).toMatchObject({ type: "pull_request", action: "open", changeNumber: 7, headRef: "feat", baseRef: "main", sha: "shaMR", fork: true });
  });

  it("posts a commit status mapped from the run state", async () => {
    const record = { statuses: [] as unknown[] };
    const p = makeProvider({ record });
    await p.createRunStatus({ installationId: "55", repositoryId: "100", sha: "sha", status: "succeeded", context: "flowwright", auth: { token: "at" } });
    await p.createRunStatus({ installationId: "55", repositoryId: "100", sha: "sha", status: "failed", context: "flowwright", auth: { token: "at" } });
    expect((record.statuses as Array<{ state: string }>).map((s) => s.state)).toEqual(["success", "failed"]);
  });

  it("lists open merge requests as normalized PRs (fork detection)", async () => {
    const client = { ...fakeClient({ statuses: [] }), MergeRequests: { all: async () => [
      { iid: 7, source_branch: "feat", target_branch: "main", sha: "shaMR", source_project_id: 100, target_project_id: 100, author: { id: 5, username: "dev" } },
      { iid: 8, source_branch: "forked", target_branch: "main", sha: "shaFork", source_project_id: 200, target_project_id: 100, author: { id: 6, username: "ext" } },
    ] } } as GitLabClient;
    const p = new GitLabProvider({ clientId: "c", clientSecret: "s", redirectUri: "r", clientFactory: () => client });
    const prs = await p.listPullRequests("55", null, "100", { token: "at" });
    expect(prs).toEqual([
      { number: 7, headRef: "feat", baseRef: "main", headSha: "shaMR", fork: false, author: { id: "5", login: "dev" } },
      { number: 8, headRef: "forked", baseRef: "main", headSha: "shaFork", fork: true, author: { id: "6", login: "ext" } },
    ]);
  });

  it("lists group members INCLUDING inherited (subgroup nesting) and maps access levels", async () => {
    let opts: Record<string, unknown> | undefined;
    const client = { ...fakeClient({ statuses: [] }), GroupMembers: { all: async (_id: string | number, o?: Record<string, unknown>) => { opts = o; return [
      { id: 1, username: "owner", access_level: 50 },
      { id: 2, username: "dev", access_level: 30 },
      { id: 3, username: "guest", access_level: 10 },
    ]; } } } as GitLabClient;
    const p = new GitLabProvider({ clientId: "c", clientSecret: "s", redirectUri: "r", clientFactory: () => client });
    const members = await p.listOrgMembers("55", null, "acme/sub", { token: "at" });
    // The `/members/all` endpoint (inherited members) must be requested for nested subgroups.
    expect(opts?.includeInherited).toBe(true);
    expect(members).toEqual([
      { providerUserId: "1", login: "owner", role: "admin" },
      { providerUserId: "2", login: "dev", role: "member" },
      { providerUserId: "3", login: "guest", role: "guest" },
    ]);
  });
});
