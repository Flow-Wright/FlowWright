/**
 * neutrality proof: the REAL GitLabProvider drives the SAME core services as
 * GitHub — connect (OAuth), sync, link, webhook ingest, and event consumption —
 * with all GitLab specifics confined to the adapter. Offline: OAuth via a stub
 * fetch, REST via an injected @gitbeaker client, over an in-memory store.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import {
  SourceControlProviderRegistry,
  connectInstallation,
  linkProjectRepository,
  setProjectTriggerPolicy,
  resolveInstallationAuth,
  ingestProviderWebhook,
  createProject,
  createWorkspace,
  userActor,
  type ServiceContext,
  type Principal,
} from "@flowwright/control-plane";
import { GitLabProvider, type GitLabClient } from "../src/gitlab-provider.js";

let dir: string;
let store: RunStore;
let seq = 0;
const SECRET = Buffer.alloc(32, 7); // AES-256 key (32 bytes)
const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };

function gitlabClient(): GitLabClient {
  return {
    Projects: {
      all: async () => [{ id: 100, name: "api", path_with_namespace: "acme/api", http_url_to_repo: "https://gitlab.com/acme/api.git", web_url: "w", default_branch: "main", visibility: "private", archived: false, namespace: { full_path: "acme" } }],
      show: async () => ({ id: 100, name: "api", path_with_namespace: "acme/api", http_url_to_repo: "u", web_url: "w", default_branch: "main" }),
    },
    CommitStatuses: { add: async () => ({}) },
    Branches: { all: async () => [{ name: "main", commit: { id: "s1" } }] },
    Commits: { all: async () => [], show: async () => ({ id: "s1" }) },
    RepositoryFiles: { show: async () => ({ file_path: "pipeline.ts" }) },
  };
}

function oauthFetch(): typeof fetch {
  return (async (input: string | URL): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    if (url.pathname === "/oauth/token") return new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 7200 }), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/v4/user") return new Response(JSON.stringify({ id: 55, username: "dev" }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

function registry(): SourceControlProviderRegistry {
  return new SourceControlProviderRegistry([
    new GitLabProvider({ clientId: "cid", clientSecret: "csec", redirectUri: "https://fw.test/api/providers/gitlab/callback", fetch: oauthFetch(), clientFactory: () => gitlabClient() }),
  ]);
}

function ctx(): ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 1000, genId: () => `id${++seq}`, actor: "tester", providerRegistry: registry(), secretKey: SECRET };
}

function fakeReqRes(headers: Record<string, string>, rawBody: string): { req: IncomingMessage; res: ServerResponse; result: () => { status: number; body: unknown } } {
  let status = 0;
  let body: unknown;
  const req = { headers } as unknown as IncomingMessage;
  const res = { writeHead(s: number) { status = s; return this; }, end(c?: string) { if (c) body = JSON.parse(c); return this; } } as unknown as ServerResponse;
  return { req, res, result: () => ({ status, body }) };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-gl-"));
  store = await openRunStore(join(dir, "state.db"));
  await store.addUser({ id: admin.id, name: admin.name, tokenHash: "th", role: admin.role, createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("GitLab end-to-end through shared core services", () => {
  it("connects via OAuth, links, and a webhook creates exactly one run", async () => {
    const wsr = await createWorkspace(ctx(), admin, { slug: "team", name: "Team" });
    if (!wsr.ok) throw new Error("ws");

    // Connect via OAuth code → stores tokens + generates a webhook secret + syncs repos.
    const inst = await connectInstallation(ctx(), userActor(admin), wsr.value.id, "gitlab", { providerInstallationId: "", code: "abc" });
    expect(inst.ok).toBe(true);
    if (!inst.ok) return;
    expect(inst.value.repositoryCount).toBe(1);
    const row = (await store.getProviderInstallation(inst.value.id))!;
    expect(row.credentialId).not.toBeNull(); // OAuth token stored as a credential reference
    expect(row.webhookSecretCredentialId).not.toBeNull();

    const project = await createProject(ctx(), { name: "linked", repo: "r", workspaceId: wsr.value.id });
    if (!project.ok) throw new Error("proj");
    const link = await linkProjectRepository(ctx(), userActor(admin), wsr.value.id, project.value.id, { installationId: inst.value.id, providerRepositoryId: "100", pipelinePath: "pipeline.ts" });
    if (!link.ok) throw new Error("link");
    const trig = await setProjectTriggerPolicy(ctx(), userActor(admin), wsr.value.id, project.value.id, { push: { branches: ["main"] } });
    if (!trig.ok) throw new Error("trig");

    // FlowWright generated the webhook secret; retrieve it to sign the delivery.
    const secret = (await resolveInstallationAuth(ctx(), row)).webhookSecret!;
    expect(secret).toBeTruthy();

    const payload = JSON.stringify({ object_kind: "push", ref: "refs/heads/main", after: "sha-abc", project: { id: 100 }, user: { id: 5, username: "dev" } });
    const { req, res, result } = fakeReqRes({ "x-gitlab-token": secret, "x-gitlab-event": "Push Hook", "x-gitlab-event-uuid": "d-1" }, payload);
    await ingestProviderWebhook(req, payload, res, { ctx: ctx() }, "gitlab");
    expect(result().status).toBe(202);
    await new Promise((r) => setImmediate(r));

    // Exactly one run, stamped with GitLab source context — via the SAME services as GitHub.
    expect(await store.countQueued()).toBe(1);
    const runs = await store.listProjectRuns(project.value.id, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.source).toMatchObject({ provider: "gitlab", repositoryId: "100", deliveryId: "d-1" });
    expect(runs[0]?.gitSha).toBe("sha-abc");

    // A webhook with a wrong token is rejected (401) and creates nothing.
    const bad = fakeReqRes({ "x-gitlab-token": "nope", "x-gitlab-event": "Push Hook", "x-gitlab-event-uuid": "d-2" }, payload);
    await ingestProviderWebhook(bad.req, payload, bad.res, { ctx: ctx() }, "gitlab");
    expect(bad.result().status).toBe(401);
    await new Promise((r) => setImmediate(r));
    expect(await store.countQueued()).toBe(1);
  });
});
