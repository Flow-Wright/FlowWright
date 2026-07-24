/**
 * admin-managed provider *app* config. Upsert encrypts secrets into an
 * instance credential and rebuilds the live registry via injected factories (proving
 * control-plane stays SDK-free); reads never leak the secret; delete removes the row +
 * credential and unregisters the adapter. Runs against an in-memory store + a fake
 * registry/factory (no provider SDK).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import * as svc from "../src/services/index.js";
import { SourceControlProviderRegistry, type ProviderAdapterFactories, type ResolvedProviderAppConfig, type SourceControlProvider } from "../src/source-control/provider-adapter.js";
import { createProviderConfig, deleteProviderConfig, getProviderConfigDto, listProviderConfigDtos, rebuildProviderRegistry, SOURCE_CONTROL_VERSION_META_KEY, testProviderConfig, updateProviderConfig } from "../src/source-control/provider-config.js";

const SECRET = Buffer.alloc(32, 9);

let dir: string;
let store: RunStore;
let seq = 0;
/** The plaintext config each factory last received — lets tests assert secrets flow through. */
let lastResolved: Record<string, ResolvedProviderAppConfig> = {};

/** Minimal factories: register a name-only adapter when a provider's secret is present
 * (github needs a private key, gitlab a client secret), else null (insufficient config). */
function factories(): ProviderAdapterFactories {
  const make = (need: keyof ResolvedProviderAppConfig, extra?: Partial<SourceControlProvider>) => (config: ResolvedProviderAppConfig): SourceControlProvider | null => {
    lastResolved[config.provider] = config;
    if (config[need] === undefined) return null;
    return { name: config.provider, ...extra } as unknown as SourceControlProvider;
  };
  // github's adapter can verify app credentials (test-connection); gitlab's cannot.
  return { github: make("privateKey", { verifyAppCredentials: async () => ({ ok: true, detail: "authenticated as fw" }) }), gitlab: make("clientSecret") };
}

function ctx(overrides: Partial<svc.ServiceContext> = {}): svc.ServiceContext {
  return {
    store,
    logsRoot: join(dir, "runs"),
    env: {},
    now: () => 1000,
    genId: () => `id${++seq}`,
    actor: "admin",
    providerRegistry: new SourceControlProviderRegistry(),
    providerFactories: factories(),
    secretKey: SECRET,
    externalBaseUrl: "https://fw.test",
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-scm-cfg-"));
  store = await openRunStore(join(dir, "state.db"));
  seq = 0;
  lastResolved = {};
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("provider-config (multiple app configurations)", () => {
  it("lists no configs before any are created", async () => {
    expect(await listProviderConfigDtos(ctx())).toEqual([]);
  });

  it("creates github: mints an id, encrypts secrets to an instance credential, registers the adapter under the id, hides the secret", async () => {
    const c = ctx();
    const r = await createProviderConfig(c, { provider: "github", label: "Primary", appId: "123", appSlug: "fw-ci", privateKey: "-----KEY-----", webhookSecret: "whsec" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const id = r.value.id;
    // DTO is non-secret, marked configured, with per-config derived URLs (id != provider).
    expect(r.value).toMatchObject({ provider: "github", label: "Primary", configured: true, enabled: true, appId: "123", appSlug: "fw-ci", hasSecret: true });
    expect(r.value.callbackUrl).toBe(`https://fw.test/api/providers/github/${id}/callback`);
    expect(r.value.webhookUrl).toBe(`https://fw.test/api/providers/github/${id}/webhook`);
    expect(JSON.stringify(r.value)).not.toContain("-----KEY-----");

    // Live registry now has an adapter under the config id (built by the injected factory).
    expect(c.providerRegistry!.has(id)).toBe(true);
    expect(lastResolved["github"]).toMatchObject({ privateKey: "-----KEY-----", webhookSecret: "whsec" });

    // Secret is stored encrypted in an instance-scoped credential, not in the row.
    const row = await store.getProviderConfig(id);
    expect(row?.secretCredentialId).toBeTruthy();
    const cred = await store.getCredential(row!.secretCredentialId!);
    expect(cred).toMatchObject({ scopeKind: "instance", scopeRef: null });
    expect(cred!.valueEnc).not.toContain("-----KEY-----"); // encrypted at rest

    // Version bumped for worker pickup.
    expect(await store.getMeta(SOURCE_CONTROL_VERSION_META_KEY)).toBe("1");
  });

  it("supports multiple apps of the same provider, each under its own id", async () => {
    const c = ctx();
    const a = await createProviderConfig(c, { provider: "github", label: "Org A", appId: "1", appSlug: "a", privateKey: "k1", webhookSecret: "w1" });
    const b = await createProviderConfig(c, { provider: "github", label: "Org B", appId: "2", appSlug: "b", privateKey: "k2", webhookSecret: "w2" });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.value.id).not.toBe(b.value.id);
    expect(c.providerRegistry!.has(a.value.id)).toBe(true);
    expect(c.providerRegistry!.has(b.value.id)).toBe(true);
    expect((await listProviderConfigDtos(c)).map((p) => p.label).sort()).toEqual(["Org A", "Org B"]);
  });

  it("keeps stored secrets on a partial update (metadata-only PATCH)", async () => {
    const c = ctx();
    const created = await createProviderConfig(c, { provider: "github", appId: "1", appSlug: "s", privateKey: "-----KEY-----", webhookSecret: "whsec" });
    if (!created.ok) return;
    const id = created.value.id;
    const before = (await store.getProviderConfig(id))!.secretCredentialId;
    // Update only appId — no secrets in the body.
    const r = await updateProviderConfig(c, id, { appId: "2", appSlug: "s" });
    expect(r.ok).toBe(true);
    const row = await store.getProviderConfig(id);
    expect(row?.appId).toBe("2");
    expect(row?.secretCredentialId).toBe(before); // same credential kept
    // Rebuild still resolves the retained private key (adapter stays registered).
    expect(c.providerRegistry!.has(id)).toBe(true);
    expect(lastResolved["github"]).toMatchObject({ privateKey: "-----KEY-----" });
  });

  it("updating an unknown id is a not_found", async () => {
    const r = await updateProviderConfig(ctx(), "nope", { provider: "github", appId: "1", appSlug: "s" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("not_found");
  });

  it("does not register a provider that is enabled but has no secret", async () => {
    const c = ctx();
    // gitlab requires a client secret; omit it.
    const r = await createProviderConfig(c, { provider: "gitlab", clientId: "cid" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ configured: false, hasSecret: false });
    expect(c.providerRegistry!.has(r.value.id)).toBe(false);
  });

  it("deletes a provider config, its credential, and unregisters the adapter", async () => {
    const c = ctx();
    const created = await createProviderConfig(c, { provider: "github", appId: "1", appSlug: "s", privateKey: "k", webhookSecret: "w" });
    if (!created.ok) return;
    const id = created.value.id;
    const credId = (await store.getProviderConfig(id))!.secretCredentialId!;
    const del = await deleteProviderConfig(c, id);
    expect(del.ok && del.value.deleted).toBe(true);
    expect(await store.getProviderConfig(id)).toBeNull();
    expect(await store.getCredential(credId)).toBeNull(); // credential removed
    expect(c.providerRegistry!.has(id)).toBe(false);
    expect(await store.getMeta(SOURCE_CONTROL_VERSION_META_KEY)).toBe("2"); // create=1, delete=2
  });

  it("rebuildProviderRegistry always keeps the fake provider and skips misconfigured rows", async () => {
    // Persist a github row directly with no secret credential; rebuild must not throw.
    await store.upsertProviderConfig({ id: "github", provider: "github", label: null, enabled: true, appId: "1", appSlug: "s", clientId: null, baseUrl: null, secretCredentialId: null, createdAt: 0, updatedAt: 0 });
    const c = ctx();
    await rebuildProviderRegistry(c);
    expect(c.providerRegistry!.has("fake")).toBe(true);
    expect(c.providerRegistry!.has("github")).toBe(false); // no secret → factory returned null
  });

  it("tests a configured github app's credentials via the adapter, and reports unsupported/not-configured otherwise", async () => {
    const c = ctx();
    const gh = await createProviderConfig(c, { provider: "github", appId: "1", appSlug: "s", privateKey: "k", webhookSecret: "w" });
    if (!gh.ok) return;
    // GitHub adapter implements verifyAppCredentials → real result surfaced.
    const okRes = await testProviderConfig(c, gh.value.id);
    expect(okRes.ok && okRes.value).toEqual({ ok: true, detail: "authenticated as fw" });

    // GitLab adapter lacks verifyAppCredentials → unsupported.
    const gl = await createProviderConfig(c, { provider: "gitlab", clientId: "cid", clientSecret: "sec" });
    if (!gl.ok) return;
    const glRes = await testProviderConfig(c, gl.value.id);
    expect(glRes.ok && glRes.value.ok).toBe(false);
    expect(glRes.ok && glRes.value.detail).toMatch(/not supported/);

    // A secret-less row is "not configured"; an unknown id is not_found.
    await store.upsertProviderConfig({ id: "bare", provider: "github", label: null, enabled: true, appId: "1", appSlug: "s", clientId: null, baseUrl: null, secretCredentialId: null, createdAt: 0, updatedAt: 0 });
    const bare = await testProviderConfig(c, "bare");
    expect(bare.ok && bare.value).toEqual({ ok: false, detail: "not configured" });
    const missing = await testProviderConfig(c, "nope");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.kind).toBe("not_found");
  });

  it("omits derived URLs when externalBaseUrl is unset", async () => {
    const c = ctx();
    delete (c as { externalBaseUrl?: string }).externalBaseUrl;
    const created = await createProviderConfig(c, { provider: "github", appId: "1", appSlug: "s", privateKey: "k", webhookSecret: "w" });
    if (!created.ok) return;
    const dto = await getProviderConfigDto(c, created.value.id);
    expect(dto).toMatchObject({ callbackUrl: null, webhookUrl: null });
  });
});
