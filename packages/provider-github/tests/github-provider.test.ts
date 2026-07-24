/**
 * GitHub App adapter tests. Fully offline: a stub `fetch` returns canned
 * GitHub REST responses, so we assert the adapter's mapping/pagination/token
 * minting without any network or a real App.
 */
import { describe, it, expect } from "vitest";
import { GitHubAppProvider } from "../src/github-provider.js";

// A minimal RS256 test key (PKCS#8) — used only so @octokit/app can sign a JWT
// locally; the stub fetch never validates it.
import { generateKeyPairSync } from "node:crypto";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

interface StubRoute {
  method: string;
  /** Match against the request path (pathname only). */
  test: (url: URL) => boolean;
  body: unknown;
  status?: number;
}

function stubFetch(routes: StubRoute[], calls: Array<{ method: string; url: string; body: unknown }>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string") { try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; } }
    calls.push({ method, url: url.pathname, body: parsedBody });
    const route = routes.find((r) => r.method === method && r.test(url));
    if (route === undefined) return new Response(JSON.stringify({ message: "not stubbed" }), { status: 404, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

function makeProvider(routes: StubRoute[], calls: Array<{ method: string; url: string; body: unknown }>): GitHubAppProvider {
  return new GitHubAppProvider({
    appId: "12345",
    appSlug: "flowwright-ci",
    privateKey,
    webhookSecret: "whsec",
    fetch: stubFetch(routes, calls),
  });
}

const INSTALLATION = {
  id: 42,
  account: { id: 7, login: "acme", type: "Organization" },
  repository_selection: "selected",
  permissions: { contents: "read", metadata: "read" },
};

function repo(id: number, name: string) {
  return { id, name, full_name: `acme/${name}`, owner: { login: "acme" }, clone_url: `https://github.com/acme/${name}.git`, html_url: `https://github.com/acme/${name}`, default_branch: "main", private: true, archived: false, visibility: "private" };
}

describe("GitHubAppProvider", () => {
  it("normalizes an installation from GET /app/installations/{id}", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const provider = makeProvider([{ method: "GET", test: (u) => u.pathname === "/app/installations/42", body: INSTALLATION }], calls);
    const inst = await provider.completeInstallation({ providerInstallationId: "42" });
    expect(inst).toMatchObject({ providerInstallationId: "42", accountId: "7", accountLogin: "acme", accountType: "organization", repositorySelection: "selected" });
    expect(inst.permissions).toEqual({ contents: "read", metadata: "read" });
  });

  it("paginates listRepositories and reports a next cursor only on a full page", async () => {
    const full = Array.from({ length: 100 }, (_, i) => repo(1000 + i, `r${i}`));
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const provider = makeProvider(
      [
        { method: "GET", test: (u) => u.pathname === "/installation/repositories" && u.searchParams.get("page") === "1", body: { total_count: 101, repositories: full } },
        { method: "GET", test: (u) => u.pathname === "/installation/repositories" && u.searchParams.get("page") === "2", body: { total_count: 101, repositories: [repo(2000, "last")] } },
        { method: "POST", test: (u) => u.pathname === "/app/installations/42/access_tokens", body: { token: "x", expires_at: "2026-07-03T01:00:00Z" } },
      ],
      calls,
    );
    const page1 = await provider.listRepositories("42", null);
    expect(page1.repositories).toHaveLength(100);
    expect(page1.repositories[0]).toMatchObject({ providerRepositoryId: "1000", fullName: "acme/r0", owner: "acme", defaultBranch: "main", visibility: "private", archived: false });
    expect(page1.nextCursor).toBe("2");
    const page2 = await provider.listRepositories("42", null, "2");
    expect(page2.repositories).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
  });

  it("lists branches and detects a file at a ref (multibranch auto-onboarding)", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const provider = makeProvider(
      [
        { method: "POST", test: (u) => u.pathname === "/app/installations/42/access_tokens", body: { token: "x", expires_at: "2026-07-03T01:00:00Z" } },
        { method: "GET", test: (u) => u.pathname === "/repositories/1000", body: { full_name: "acme/api" } },
        { method: "GET", test: (u) => u.pathname === "/repos/acme/api/branches", body: [{ name: "main", commit: { sha: "s1" } }, { name: "dev", commit: { sha: "s2" } }] },
        // pipeline.ts exists on main only; dev falls through to a 404 (not stubbed).
        { method: "GET", test: (u) => u.pathname === "/repos/acme/api/contents/pipeline.ts" && u.searchParams.get("ref") === "main", body: { path: "pipeline.ts" } },
      ],
      calls,
    );
    const branches = await provider.listBranches("42", null, "1000");
    expect(branches).toEqual([{ name: "main", commitSha: "s1" }, { name: "dev", commitSha: "s2" }]);
    expect(await provider.pathExistsAtRef("42", null, "1000", "pipeline.ts", "main")).toBe(true);
    expect(await provider.pathExistsAtRef("42", null, "1000", "pipeline.ts", "dev")).toBe(false);
  });

  it("lists commits on a ref and fetches a single commit by sha", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const provider = makeProvider(
      [
        { method: "POST", test: (u) => u.pathname === "/app/installations/42/access_tokens", body: { token: "x", expires_at: "2026-07-03T01:00:00Z" } },
        { method: "GET", test: (u) => u.pathname === "/repositories/1000", body: { full_name: "acme/api" } },
        {
          method: "GET",
          test: (u) => u.pathname === "/repos/acme/api/commits" && u.searchParams.get("sha") === "main",
          body: [{ sha: "s1", commit: { message: "Fix bug\n\nDetails here", author: { name: "Ada", email: "ada@example.com", date: "2026-07-01T00:00:00Z" } } }],
        },
        {
          method: "GET",
          test: (u) => u.pathname === "/repos/acme/api/commits/s1",
          body: { sha: "s1", commit: { message: "Fix bug", author: { name: "Ada", email: "ada@example.com", date: "2026-07-01T00:00:00Z" } } },
        },
      ],
      calls,
    );
    const commits = await provider.listCommits!("42", null, "1000", "main");
    expect(commits).toEqual([{ sha: "s1", message: "Fix bug", authorName: "Ada", authorEmail: "ada@example.com", authoredAt: Date.parse("2026-07-01T00:00:00Z") }]);
    const commit = await provider.getCommit!("42", null, "1000", "s1");
    expect(commit).toEqual({ sha: "s1", message: "Fix bug", authorName: "Ada", authorEmail: "ada@example.com", authoredAt: Date.parse("2026-07-01T00:00:00Z") });
    expect(await provider.getCommit!("42", null, "1000", "missing")).toBeNull();
  });

  it("reports installation health on refresh", async () => {
    const active = makeProvider([{ method: "GET", test: (u) => u.pathname === "/app/installations/42", body: { ...INSTALLATION } }], []);
    expect((await active.refreshInstallation("42", null)).state).toBe("active");
    const suspended = makeProvider([{ method: "GET", test: (u) => u.pathname === "/app/installations/42", body: { ...INSTALLATION, suspended_at: "2026-07-04T00:00:00Z" } }], []);
    expect((await suspended.refreshInstallation("42", null)).state).toBe("suspended");
  });

  it("mints a read-only, repo-scoped checkout credential", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const provider = makeProvider(
      [{ method: "POST", test: (u) => u.pathname === "/app/installations/42/access_tokens", body: { token: "ghs_shortlived", expires_at: "2026-07-03T01:00:00Z" } }],
      calls,
    );
    const cred = await provider.createCheckoutCredential({ installationId: "42", repositoryId: "1000" });
    expect(cred.token).toBe("ghs_shortlived");
    expect(cred.username).toBe("x-access-token");
    expect(cred.expiresAt).toBe(Date.parse("2026-07-03T01:00:00Z"));
    const mint = calls.find((c) => c.url === "/app/installations/42/access_tokens");
    expect(mint?.body).toMatchObject({ repository_ids: [1000], permissions: { contents: "read", metadata: "read" } });
  });

  it("builds a redirect install URL carrying the signed state", () => {
    const provider = makeProvider([], []);
    expect(provider.installUrl("st.at3")).toBe("https://github.com/apps/flowwright-ci/installations/new?state=st.at3");
  });

  it("revokes an installation via DELETE and swallows provider errors", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const provider = makeProvider([{ method: "DELETE", test: (u) => u.pathname === "/app/installations/42", body: {}, status: 204 }], calls);
    await expect(provider.revokeInstallation("42", null)).resolves.toBeUndefined();
    expect(calls.some((c) => c.method === "DELETE" && c.url === "/app/installations/42")).toBe(true);
    // A 404 (already removed) must not throw.
    const provider404 = makeProvider([], calls);
    await expect(provider404.revokeInstallation("99", null)).resolves.toBeUndefined();
  });

  it("reports capabilities", async () => {
    const provider = makeProvider([], []);
    expect(provider.capabilities()).toEqual({ commitStatus: true, richChecks: true, pullRequestComments: true, repositoryDiscovery: true, fileDiscovery: true, pullRequestDiscovery: true, memberDiscovery: true });
    expect(await provider.verifyWebhook({ headers: {}, rawBody: "" }, undefined)).toBeNull();
  });

  it("posts a commit status mapped from the run state, with context + details url", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const provider = makeProvider(
      [
        { method: "POST", test: (u) => u.pathname === "/app/installations/42/access_tokens", body: { token: "ghs_x", expires_at: "2026-07-03T01:00:00Z" } },
        { method: "POST", test: (u) => u.pathname === "/repos/acme/api/statuses/sha-1", body: {} },
      ],
      calls,
    );
    // repositoryFullName avoids the GET-by-id lookup.
    await provider.createRunStatus({ installationId: "42", repositoryId: "1000", repositoryFullName: "acme/api", sha: "sha-1", status: "succeeded", description: "Succeeded", detailsUrl: "https://fw.test/w/team/runs/r1", context: "flowwright" });
    const post = calls.find((c) => c.url === "/repos/acme/api/statuses/sha-1");
    expect(post?.body).toMatchObject({ state: "success", context: "flowwright", description: "Succeeded", target_url: "https://fw.test/w/team/runs/r1" });

    // Run-state → commit-state mapping.
    for (const [status, state] of [["queued", "pending"], ["running", "pending"], ["failed", "failure"], ["cancelled", "error"]] as const) {
      await provider.createRunStatus({ installationId: "42", repositoryId: "1000", repositoryFullName: "acme/api", sha: "sha-1", status, context: "flowwright" });
    }
    const states = calls.filter((c) => c.url === "/repos/acme/api/statuses/sha-1").map((c) => (c.body as { state: string }).state);
    expect(states).toEqual(["success", "pending", "pending", "failure", "error"]);
  });

  it("verifies app credentials via GET /app (test connection)", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const ok = makeProvider([{ method: "GET", test: (u) => u.pathname === "/app", body: { slug: "flowwright-ci" } }], calls);
    expect(await ok.verifyAppCredentials()).toEqual({ ok: true, detail: "authenticated as flowwright-ci" });
    expect(calls.some((c) => c.method === "GET" && c.url === "/app")).toBe(true);

    // Bad appId/key → the JWT is rejected; detail is status-only (never the key).
    const bad = makeProvider([{ method: "GET", test: (u) => u.pathname === "/app", body: { message: "bad" }, status: 401 }], []);
    const res = await bad.verifyAppCredentials();
    expect(res.ok).toBe(false);
    expect(res.detail).toBe("HTTP 401");
  });
});
