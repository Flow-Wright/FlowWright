/**
 * Credential providers. A credential's value can live in the built-in
 * encrypted store *or* in an external system (an env var, a file, HashiCorp
 * Vault). Each provider resolves a {@link CredentialRow} to its canonical
 * plaintext — a raw string for single-value types, or a JSON object for
 * multi-field types (usernamePassword / sshPrivateKey) — which the run resolver
 * then binds exactly as it does a stored value.
 *
 * Invariants: a provider error never carries the value or a provider token;
 * lookups honor a timeout and the stage's cancellation signal; provider-backed
 * credentials keep `value_enc = NULL` (nothing is stored in FlowWright).
 */
import { readFile } from "node:fs/promises";
import type { CredentialRow } from "@flowwright/runtime";
import type { CredentialProvidersConfig } from "@flowwright/api-contract";
import { decryptSecret } from "./secrets.js";

/** A provider lookup failure. `reason` is a stable, non-sensitive code for audit. */
export class CredentialProviderError extends Error {
  constructor(
    readonly reason: string,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = "CredentialProviderError";
  }
}

export interface CredentialResolveContext {
  /** Cancels the lookup when the stage is cancelled. */
  readonly signal: AbortSignal;
  /** Root key for the built-in encrypted store (undefined → builtin unavailable). */
  readonly secretKey?: Buffer;
  /** Base environment, for the env-reference provider. */
  readonly env: Record<string, string>;
  /** Per-lookup timeout (ms) for external providers. Default 10s. */
  readonly timeoutMs?: number;
}

export interface CredentialProvider {
  readonly name: string;
  /** Resolve to canonical plaintext (raw string, or JSON for multi-field types). */
  resolve(cred: CredentialRow, ctx: CredentialResolveContext): Promise<string>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** A signal that fires on stage cancellation OR a per-lookup timeout. */
function lookupSignal(ctx: CredentialResolveContext): AbortSignal {
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]);
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");
}

/** Built-in encrypted store: decrypt `value_enc` with the root key. */
class BuiltinProvider implements CredentialProvider {
  readonly name = "builtin";
  async resolve(cred: CredentialRow, ctx: CredentialResolveContext): Promise<string> {
    if (ctx.secretKey === undefined) throw new CredentialProviderError("no_secret_key");
    if (cred.valueEnc === null) throw new CredentialProviderError("no_stored_value");
    try {
      return decryptSecret(ctx.secretKey, cred.valueEnc);
    } catch {
      throw new CredentialProviderError("decrypt_failed");
    }
  }
}

/** Environment reference: `provider_ref` names an env var on the daemon. */
class EnvProvider implements CredentialProvider {
  readonly name = "env";
  async resolve(cred: CredentialRow, ctx: CredentialResolveContext): Promise<string> {
    const ref = cred.providerRef;
    if (ref === null || ref === "") throw new CredentialProviderError("missing_provider_ref");
    const value = ctx.env[ref];
    if (value === undefined) throw new CredentialProviderError("not_found", `env reference "${ref}" is not set`);
    return value;
  }
}

/** File reference: `provider_ref` is a path read at resolve time. */
class FileProvider implements CredentialProvider {
  readonly name = "file";
  async resolve(cred: CredentialRow, ctx: CredentialResolveContext): Promise<string> {
    const ref = cred.providerRef;
    if (ref === null || ref === "") throw new CredentialProviderError("missing_provider_ref");
    try {
      return await readFile(ref, { encoding: "utf8", signal: lookupSignal(ctx) });
    } catch (e) {
      throw new CredentialProviderError(isAbort(e) ? "timeout" : "not_found", "file reference not readable");
    }
  }
}

export interface VaultProviderConfig {
  /** Base address, e.g. `https://vault.example.com:8200`. */
  readonly address: string;
  /** Vault token (resolved from indirection at construction — never a literal in config). */
  readonly token: string;
  /** KV v2 mount; defaults to `secret`. */
  readonly mount?: string;
  /** Enterprise namespace, if any. */
  readonly namespace?: string;
  /** Injectable fetch for tests; defaults to the global `fetch`. */
  readonly fetchImpl?: typeof fetch;
}

/**
 * HashiCorp Vault (KV v2). `provider_ref` is `path` (returns the whole secret as
 * JSON) or `path#field` (returns one field's string). Honors timeout/cancel; a
 * failure never surfaces the token or the value.
 */
export class VaultProvider implements CredentialProvider {
  readonly name = "vault";
  constructor(private readonly cfg: VaultProviderConfig) {}

  async resolve(cred: CredentialRow, ctx: CredentialResolveContext): Promise<string> {
    const ref = cred.providerRef;
    if (ref === null || ref === "") throw new CredentialProviderError("missing_provider_ref");
    const [path, field] = ref.split("#");
    const mount = this.cfg.mount ?? "secret";
    const url = `${this.cfg.address.replace(/\/+$/, "")}/v1/${mount}/data/${path}`;
    const fetchImpl = this.cfg.fetchImpl ?? fetch;

    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: {
          "X-Vault-Token": this.cfg.token,
          ...(this.cfg.namespace !== undefined ? { "X-Vault-Namespace": this.cfg.namespace } : {}),
        },
        signal: lookupSignal(ctx),
      });
    } catch (e) {
      throw new CredentialProviderError(isAbort(e) ? "timeout" : "provider_error", "vault request failed");
    }
    if (!res.ok) throw new CredentialProviderError("provider_error", `vault responded ${res.status}`);

    let body: { data?: { data?: Record<string, unknown> } };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new CredentialProviderError("provider_error", "vault response was not JSON");
    }
    const data = body.data?.data ?? {};
    if (field !== undefined && field !== "") {
      const v = data[field];
      if (typeof v !== "string") throw new CredentialProviderError("not_found", `field "${field}" missing in vault secret`);
      return v;
    }
    // No field selector: return the whole map as JSON (matches multi-field types
    // when the Vault secret uses the canonical keys, e.g. username/password).
    return JSON.stringify(data);
  }
}

/** Dispatches resolution by `cred.provider`. Unknown provider → fail closed. */
export class CredentialProviderRegistry {
  private readonly providers = new Map<string, CredentialProvider>();
  constructor(providers: CredentialProvider[] = []) {
    for (const p of providers) this.providers.set(p.name, p);
  }
  register(provider: CredentialProvider): void {
    this.providers.set(provider.name, provider);
  }
  has(name: string): boolean {
    return this.providers.has(name);
  }
  names(): string[] {
    return [...this.providers.keys()];
  }
  resolve(cred: CredentialRow, ctx: CredentialResolveContext): Promise<string> {
    const provider = this.providers.get(cred.provider);
    if (provider === undefined) {
      return Promise.reject(new CredentialProviderError("provider_unavailable", `no credential provider "${cred.provider}"`));
    }
    return provider.resolve(cred, ctx);
  }
}

/** The always-available providers that need no external configuration. */
export function createDefaultProviderRegistry(): CredentialProviderRegistry {
  return new CredentialProviderRegistry([new BuiltinProvider(), new EnvProvider(), new FileProvider()]);
}

/**
 * Build a registry from config-as-code. Starts from the defaults and
 * adds external providers (Vault). `resolveSecretRef` resolves
 * `{ fromEnv }` / `{ fromFile }` indirection for the provider token — config
 * never carries a literal secret. Returns the default registry when no external
 * provider is configured.
 */
export function buildCredentialProviderRegistry(
  config: CredentialProvidersConfig | undefined,
  resolveSecretRef: (ref: unknown) => string | undefined,
  /** Proxy-aware fetch for provider egress. Omitted → global fetch. */
  opts?: { fetch?: typeof fetch },
): CredentialProviderRegistry {
  const registry = createDefaultProviderRegistry();
  const vault = config?.vault;
  if (vault !== undefined) {
    const token = resolveSecretRef(vault.token);
    if (token === undefined || token === "") {
      throw new Error("vault credential provider configured but its token could not be resolved");
    }
    registry.register(
      new VaultProvider({
        address: vault.address,
        token,
        ...(vault.namespace !== undefined ? { namespace: vault.namespace } : {}),
        ...(vault.mount !== undefined ? { mount: vault.mount } : {}),
        ...(opts?.fetch !== undefined ? { fetchImpl: opts.fetch } : {}),
      }),
    );
  }
  return registry;
}
