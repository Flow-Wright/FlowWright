import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { CredentialRow } from "@flowwright/runtime";
import {
  CredentialProviderError,
  CredentialProviderRegistry,
  VaultProvider,
  buildCredentialProviderRegistry,
  createDefaultProviderRegistry,
} from "../src/credential-providers.js";
import { encryptSecret } from "../src/secrets.js";

function cred(partial: Partial<CredentialRow>): CredentialRow {
  return {
    id: "c1",
    name: "n",
    type: "secretText",
    scopeKind: "instance",
    scopeRef: null,
    provider: "builtin",
    valueEnc: null,
    providerRef: null,
    allowedWorkerLabels: null,
    createdAt: 0,
    updatedAt: 0,
    lastRotatedAt: null,
    lastUsedAt: null,
    ...partial,
  };
}

const ctx = (over: Partial<Parameters<CredentialProviderRegistry["resolve"]>[1]> = {}) => ({
  signal: new AbortController().signal,
  env: {} as Record<string, string>,
  ...over,
});

describe("credential providers", () => {
  const key = randomBytes(32);

  it("builtin decrypts the stored value", async () => {
    const reg = createDefaultProviderRegistry();
    const c = cred({ provider: "builtin", valueEnc: encryptSecret(key, "stored-secret") });
    expect(await reg.resolve(c, ctx({ secretKey: key }))).toBe("stored-secret");
  });

  it("env reads from the daemon environment by provider_ref", async () => {
    const reg = createDefaultProviderRegistry();
    const c = cred({ provider: "env", providerRef: "MY_TOKEN" });
    expect(await reg.resolve(c, ctx({ env: { MY_TOKEN: "from-env" } }))).toBe("from-env");
  });

  it("env fails closed when the referenced var is unset", async () => {
    const reg = createDefaultProviderRegistry();
    const c = cred({ provider: "env", providerRef: "MISSING" });
    await expect(reg.resolve(c, ctx())).rejects.toBeInstanceOf(CredentialProviderError);
  });

  it("an unknown provider fails closed", async () => {
    const reg = createDefaultProviderRegistry();
    const c = cred({ provider: "doesnotexist", providerRef: "x" });
    await expect(reg.resolve(c, ctx())).rejects.toMatchObject({ reason: "provider_unavailable" });
  });

  it("vault returns a single field via path#field and never leaks the token", async () => {
    const fetchImpl = (async (url: unknown, init: unknown) => {
      const headers = (init as { headers: Record<string, string> }).headers;
      expect(headers["X-Vault-Token"]).toBe("vault-token-xyz");
      expect(String(url)).toContain("/v1/secret/data/ci/npm");
      return new Response(JSON.stringify({ data: { data: { token: "npm-pat-123" } } }), { status: 200 });
    }) as unknown as typeof fetch;
    const reg = new CredentialProviderRegistry([new VaultProvider({ address: "https://vault.example.com:8200/", token: "vault-token-xyz", fetchImpl })]);
    const c = cred({ provider: "vault", providerRef: "ci/npm#token" });
    const value = await reg.resolve(c, ctx());
    expect(value).toBe("npm-pat-123");
  });

  it("vault returns the whole secret as JSON when no field is selected", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ data: { data: { username: "u", password: "p" } } }), { status: 200 })) as unknown as typeof fetch;
    const reg = new CredentialProviderRegistry([new VaultProvider({ address: "https://v", token: "t", fetchImpl })]);
    const c = cred({ provider: "vault", type: "usernamePassword", providerRef: "ci/registry" });
    expect(JSON.parse(await reg.resolve(c, ctx()))).toEqual({ username: "u", password: "p" });
  });

  it("vault surfaces a non-200 as provider_error without a value", async () => {
    const fetchImpl = (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
    const reg = new CredentialProviderRegistry([new VaultProvider({ address: "https://v", token: "t", fetchImpl })]);
    const c = cred({ provider: "vault", providerRef: "ci/npm#token" });
    await expect(reg.resolve(c, ctx())).rejects.toMatchObject({ reason: "provider_error" });
  });

  it("vault honors the lookup timeout (cancellation)", async () => {
    const fetchImpl = (async (_url: unknown, init: unknown) => {
      const signal = (init as { signal: AbortSignal }).signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    }) as unknown as typeof fetch;
    const reg = new CredentialProviderRegistry([new VaultProvider({ address: "https://v", token: "t", fetchImpl })]);
    const c = cred({ provider: "vault", providerRef: "ci/npm#token" });
    await expect(reg.resolve(c, ctx({ timeoutMs: 30 }))).rejects.toMatchObject({ reason: "timeout" });
  });
});

describe("file provider", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-fileprov-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads a file reference", async () => {
    const p = join(dir, "token.txt");
    await writeFile(p, "file-secret-content");
    const reg = createDefaultProviderRegistry();
    const c = cred({ provider: "file", providerRef: p });
    expect(await reg.resolve(c, ctx())).toBe("file-secret-content");
  });

  it("fails closed for a missing file", async () => {
    const reg = createDefaultProviderRegistry();
    const c = cred({ provider: "file", providerRef: join(dir, "nope") });
    await expect(reg.resolve(c, ctx())).rejects.toMatchObject({ reason: "not_found" });
  });
});

describe("buildCredentialProviderRegistry (config-as-code)", () => {
  it("registers Vault from config with a token resolved via indirection", () => {
    const reg = buildCredentialProviderRegistry(
      { vault: { address: "https://vault.example.com", token: { fromEnv: "VAULT_TOKEN" }, mount: "kv" } },
      (ref) => (ref !== null && typeof ref === "object" && "fromEnv" in ref ? "resolved-token" : undefined),
    );
    expect(reg.has("vault")).toBe(true);
    expect(reg.names().sort()).toEqual(["builtin", "env", "file", "vault"]);
  });

  it("falls back to defaults when no external provider is configured", () => {
    const reg = buildCredentialProviderRegistry(undefined, () => undefined);
    expect(reg.has("vault")).toBe(false);
    expect(reg.names().sort()).toEqual(["builtin", "env", "file"]);
  });

  it("throws when a configured Vault token cannot be resolved (fail closed)", () => {
    expect(() =>
      buildCredentialProviderRegistry({ vault: { address: "https://v", token: { fromEnv: "MISSING" } } }, () => undefined),
    ).toThrow();
  });
});
