/**
 * Admin source-control provider *app* management API: `settings:admin`-
 * gated CRUD that stores secrets encrypted, rebuilds the live registry, exposes the
 * derived callback/webhook URLs, and never returns secret material.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { hashToken, SourceControlProviderRegistry, type ProviderAdapterFactories, type ResolvedProviderAppConfig, type SourceControlProvider } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

const TOK = { admin: "fw_admin", member: "fw_member" };
let work: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;
let registry: SourceControlProviderRegistry;

const auth = (t?: string): Record<string, string> => (t ? { authorization: `Bearer ${t}` } : {});
const req = (method: string, path: string, t?: string, body?: unknown): Promise<Response> =>
  body !== undefined
    ? fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...auth(t) }, body: JSON.stringify(body) })
    : fetch(`${base}${path}`, { method, headers: auth(t) });

function factories(): ProviderAdapterFactories {
  const make = (need: keyof ResolvedProviderAppConfig, extra?: Partial<SourceControlProvider>) => (c: ResolvedProviderAppConfig): SourceControlProvider | null =>
    c[need] === undefined ? null : ({ name: c.provider, ...extra } as unknown as SourceControlProvider);
  return { github: make("privateKey", { verifyAppCredentials: async () => ({ ok: true, detail: "authenticated as fw" }) }), gitlab: make("clientSecret") };
}

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-scm-admin-"));
  store = await openRunStore(join(work, "state.db"));
  store.addUser({ id: "u-admin", name: "alice", tokenHash: hashToken(TOK.admin), role: "admin", createdAt: 1 });
  store.addUser({ id: "u-member", name: "bob", tokenHash: hashToken(TOK.member), role: "member", createdAt: 2 });
  registry = new SourceControlProviderRegistry();
  srv = await startTestServer({
    store,
    logsRoot: join(work, "runs"),
    authMode: "required",
    secretKey: Buffer.alloc(32, 7),
    externalBaseUrl: "https://fw.test",
    providerRegistry: registry,
    providerFactories: factories(),
  });
  base = srv.base;
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

const createGitHub = (body: Record<string, unknown> = {}): Promise<Response> =>
  req("POST", "/api/admin/source-control/providers", TOK.admin, { provider: "github", appId: "123", appSlug: "fw-ci", privateKey: "-----PRIVATE-----", webhookSecret: "whsec", ...body });

describe("admin source-control providers API (multiple app configurations)", () => {
  it("is gated by settings:admin; lists no configs initially", async () => {
    expect((await req("GET", "/api/admin/source-control/providers")).status).toBe(401);
    expect((await req("GET", "/api/admin/source-control/providers", TOK.member)).status).toBe(403);
    const ok = await req("GET", "/api/admin/source-control/providers", TOK.admin);
    expect(ok.status).toBe(200);
    expect((await ok.json()) as unknown[]).toEqual([]);
  });

  it("creates github on POST, mints a per-config URL, hides secrets on read, and rebuilds the live registry", async () => {
    const post = await createGitHub({ label: "Primary" });
    expect(post.status).toBe(200);
    const dto = (await post.json()) as Record<string, unknown>;
    const id = dto.id as string;
    expect(dto).toMatchObject({ provider: "github", label: "Primary", configured: true, appId: "123", appSlug: "fw-ci", hasSecret: true });
    expect(dto.callbackUrl).toBe(`https://fw.test/api/providers/github/${id}/callback`);
    expect(dto.webhookUrl).toBe(`https://fw.test/api/providers/github/${id}/webhook`);
    expect(JSON.stringify(dto)).not.toContain("PRIVATE"); // secret never returned
    // The live registry (our injected instance) now has an adapter under the config id.
    expect(registry.has(id)).toBe(true);

    // A subsequent GET (by id) still hides the secret.
    const get = await req("GET", `/api/admin/source-control/providers/${id}`, TOK.admin);
    const back = (await get.json()) as Record<string, unknown>;
    expect(back).toMatchObject({ id, hasSecret: true, configured: true });
    expect(JSON.stringify(back)).not.toContain("whsec");
  });

  it("supports two github apps and updates one by id", async () => {
    const a = (await (await createGitHub({ label: "A", appId: "1" })).json()) as { id: string };
    const b = (await (await createGitHub({ label: "B", appId: "2" })).json()) as { id: string };
    expect(a.id).not.toBe(b.id);
    expect(registry.has(a.id) && registry.has(b.id)).toBe(true);
    const patch = await req("PATCH", `/api/admin/source-control/providers/${a.id}`, TOK.admin, { appId: "9", appSlug: "s" });
    expect(patch.status).toBe(200);
    expect(((await patch.json()) as Record<string, unknown>).appId).toBe("9");
    const list = (await (await req("GET", "/api/admin/source-control/providers", TOK.admin)).json()) as Array<{ id: string }>;
    expect(list.map((p) => p.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("deletes a config by id and unregisters its adapter", async () => {
    const id = ((await (await createGitHub()).json()) as { id: string }).id;
    expect(registry.has(id)).toBe(true);
    const del = await req("DELETE", `/api/admin/source-control/providers/${id}`, TOK.admin);
    expect(del.status).toBe(200);
    expect(registry.has(id)).toBe(false);
  });

  it("tests a github app config's connection", async () => {
    const id = ((await (await createGitHub()).json()) as { id: string }).id;
    const res = await req("POST", `/api/admin/source-control/providers/${id}/test`, TOK.admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, detail: "authenticated as fw" });
    // Unknown id → 404.
    expect((await req("POST", "/api/admin/source-control/providers/nope/test", TOK.admin)).status).toBe(404);
  });

  it("rejects an unknown id and invalid bodies", async () => {
    expect((await req("GET", "/api/admin/source-control/providers/nope", TOK.admin)).status).toBe(404);
    // gitlab requires clientId.
    expect((await req("POST", "/api/admin/source-control/providers", TOK.admin, { provider: "gitlab" })).status).toBe(400);
  });
});
