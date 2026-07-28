/**
 * Admin-managed source-control provider *app* configuration.
 *
 * The GitHub App / GitLab OAuth-app registration is a first-class, DB-backed,
 * instance-admin resource — not config-as-code. This module owns storage,
 * encryption, DTO mapping, and rebuilding the live {@link SourceControlProviderRegistry}
 * from the DB. Adapter *construction* stays in the app layer via injected factories
 * (`ctx.providerFactories`), so control-plane never imports a provider SDK — the
 * dependency runs provider-github/provider-gitlab → control-plane.
 *
 * Secrets (private key, webhook secret, client secret) are stored as one instance-
 * scoped encrypted credential per provider (`scopeKind: "instance"`), mirroring the
 * per-installation blob pattern in {@link./installation-auth.ts}. The plaintext
 * secret is never returned by any read.
 */
import type { SourceControlProviderConfigRow } from "@flowwright/runtime";
import type {
  SourceControlProviderConfigDto,
  SourceControlProviderTestDto,
  PutSourceControlProviderRequest,
} from "@flowwright/api-contract";
import {
  parseCreateSourceControlProviderRequest,
  parsePutSourceControlProviderRequest,
} from "@flowwright/api-contract";
import { decryptSecret, encryptSecret } from "../secrets.js";
import {
  recordAudit,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "../services/index.js";
import { ok, fail } from "../services/index.js";
import { FakeSourceControlProvider } from "./fake-provider.js";
import type {
  ResolvedProviderAppConfig,
  SourceControlProvider,
} from "./provider-adapter.js";

/** Meta key holding a monotonically-increasing version bumped on every provider-app
 * write, so the worker can rebuild its registry when it changes (it has no HTTP host). */
export const SOURCE_CONTROL_VERSION_META_KEY = "source_control.version";

/** Providers that can be registered as apps (the fake is always present, not listed here). */
const KNOWN_PROVIDERS: ReadonlyArray<{
  provider: string;
  displayName: string;
}> = [
  { provider: "github", displayName: "GitHub" },
  { provider: "gitlab", displayName: "GitLab" },
];

/** The minimal context a registry rebuild needs — so the worker (which has no full
 * `ServiceContext`) can rebuild its registry from DB config too. */
export type RegistryRebuildContext = Pick<
  ServiceContext,
  | "store"
  | "secretKey"
  | "providerRegistry"
  | "providerFactories"
  | "externalBaseUrl"
>;

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

interface SecretBlob {
  privateKey?: string;
  webhookSecret?: string;
  clientSecret?: string;
}

/** The provider's public base URL, trailing-slash-trimmed, or null if unset. */
function normalizedBaseUrl(ctx: RegistryRebuildContext): string | null {
  const base = ctx.externalBaseUrl;
  return base === undefined || base === "" ? null : base.replace(/\/+$/, "");
}

/** Per-config route suffix (multiple app configurations): the default config (`id === provider`)
 * keeps the legacy no-configId path so already-registered apps keep working; a second
 * app of the same provider gets a distinct `/{configId}` path. */
function configSuffix(provider: string, configId: string): string {
  return configId === provider ? "" : `/${encodeURIComponent(configId)}`;
}

function callbackUrl(
  ctx: RegistryRebuildContext,
  provider: string,
  configId: string
): string | null {
  const base = normalizedBaseUrl(ctx);
  return base === null ? null : `${base}/api/providers/${provider}${configSuffix(provider, configId)}/callback`;
}

function webhookUrl(
  ctx: RegistryRebuildContext,
  provider: string,
  configId: string
): string | null {
  const base = normalizedBaseUrl(ctx);
  return base === null ? null : `${base}/api/providers/${provider}${configSuffix(provider, configId)}/webhook`;
}

/** OAuth callback for the user account-link flow (distinct from the install callback so
 * the install flow is untouched; operators register both callback URLs on the app). */
function accountCallbackUrl(
  ctx: RegistryRebuildContext,
  provider: string,
  configId: string
): string | null {
  const base = normalizedBaseUrl(ctx);
  return base === null ? null : `${base}/api/providers/${provider}${configSuffix(provider, configId)}/account-callback`;
}

/** Decrypt the stored secret blob for a provider config, or `{}` if none/unreadable. */
async function readSecretBlob(
  ctx: RegistryRebuildContext,
  credentialId: string | null
): Promise<SecretBlob> {
  if (credentialId === null || ctx.secretKey === undefined) return {};
  const cred = await ctx.store.getCredential(credentialId);
  if (cred?.valueEnc == null) return {};
  try {
    const parsed: unknown = JSON.parse(
      decryptSecret(ctx.secretKey, cred.valueEnc)
    );
    return parsed !== null && typeof parsed === "object"
      ? (parsed as SecretBlob)
      : {};
  } catch {
    return {};
  }
}

/** Resolve a config row + its secret blob into the plaintext config a factory needs. */
async function resolveProviderAppConfig(
  ctx: RegistryRebuildContext,
  row: SourceControlProviderConfigRow
): Promise<ResolvedProviderAppConfig> {
  const secrets = await readSecretBlob(ctx, row.secretCredentialId);
  const redirect = callbackUrl(ctx, row.provider, row.id);
  const accountRedirect = accountCallbackUrl(ctx, row.provider, row.id);
  return {
    provider: row.provider,
    ...(row.appId !== null ? { appId: row.appId } : {}),
    ...(row.appSlug !== null ? { appSlug: row.appSlug } : {}),
    ...(row.clientId !== null ? { clientId: row.clientId } : {}),
    ...(row.baseUrl !== null ? { baseUrl: row.baseUrl } : {}),
    ...(secrets.privateKey !== undefined
      ? { privateKey: secrets.privateKey }
      : {}),
    ...(secrets.webhookSecret !== undefined
      ? { webhookSecret: secrets.webhookSecret }
      : {}),
    ...(secrets.clientSecret !== undefined
      ? { clientSecret: secrets.clientSecret }
      : {}),
    ...(redirect !== null ? { redirectUri: redirect } : {}),
    ...(accountRedirect !== null ? { accountRedirectUri: accountRedirect } : {}),
  };
}

/**
 * Rebuild the live provider registry from DB config. Mutates the shared
 * `ctx.providerRegistry` in place (every holder sees the change) — the fake provider
 * is always registered; each enabled row is built via its injected factory. A
 * misconfigured provider is skipped rather than crashing the registry. No-op when
 * there is no registry to rebuild.
 */
export async function rebuildProviderRegistry(
  ctx: RegistryRebuildContext
): Promise<void> {
  if (ctx.providerRegistry === undefined) return;
  const fake = new FakeSourceControlProvider();
  const built: Array<{ id: string; provider: SourceControlProvider }> = [{ id: fake.name, provider: fake }];
  const factories = ctx.providerFactories ?? {};
  for (const row of await ctx.store.listProviderConfigs()) {
    if (!row.enabled) continue;
    const factory = factories[row.provider];
    if (factory === undefined) continue;
    try {
      const adapter = factory(await resolveProviderAppConfig(ctx, row));
      if (adapter !== null) built.push({ id: row.id, provider: adapter });
    } catch {
      /* a misconfigured provider is skipped, not fatal — the admin sees it stays unconfigured */
    }
  }
  ctx.providerRegistry.replaceAll(built);
}

/** Display name for a provider type (falls back to the raw key for unknowns). */
function displayNameFor(provider: string): string {
  return KNOWN_PROVIDERS.find((p) => p.provider === provider)?.displayName ?? provider;
}

function toDto(
  ctx: RegistryRebuildContext,
  row: SourceControlProviderConfigRow
): SourceControlProviderConfigDto {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    displayName: displayNameFor(row.provider),
    configured: row.enabled && row.secretCredentialId !== null,
    enabled: row.enabled,
    appId: row.appId,
    appSlug: row.appSlug,
    clientId: row.clientId,
    baseUrl: row.baseUrl,
    hasSecret: row.secretCredentialId != null,
    callbackUrl: callbackUrl(ctx, row.provider, row.id),
    accountCallbackUrl: accountCallbackUrl(ctx, row.provider, row.id),
    webhookUrl: webhookUrl(ctx, row.provider, row.id),
    updatedAt: row.updatedAt,
  };
}

/** Every configured provider app (multiple app configurations — many per provider), each
 * with its per-config derived callback/webhook URLs. The admin UI offers the "add app"
 * flow separately (the provider *types* are a fixed client-side list). */
export async function listProviderConfigDtos(
  ctx: ServiceContext
): Promise<SourceControlProviderConfigDto[]> {
  return (await ctx.store.listProviderConfigs()).map((row) => toDto(ctx, row));
}

/** One app config DTO by its id, or null if absent. */
export async function getProviderConfigDto(
  ctx: ServiceContext,
  id: string
): Promise<SourceControlProviderConfigDto | null> {
  const row = await ctx.store.getProviderConfig(id);
  return row ? toDto(ctx, row) : null;
}

/** Only the plaintext secrets present on a validated PUT request. */
function pickSecrets(req: {
  privateKey?: string | undefined;
  webhookSecret?: string | undefined;
  clientSecret?: string | undefined;
}): SecretBlob {
  return {
    ...(req.privateKey !== undefined ? { privateKey: req.privateKey } : {}),
    ...(req.webhookSecret !== undefined
      ? { webhookSecret: req.webhookSecret }
      : {}),
    ...(req.clientSecret !== undefined
      ? { clientSecret: req.clientSecret }
      : {}),
  };
}

async function bumpVersion(ctx: ServiceContext): Promise<void> {
  const current = Number.parseInt(
    (await ctx.store.getMeta(SOURCE_CONTROL_VERSION_META_KEY)) ?? "0",
    10
  );
  await ctx.store.setMeta(
    SOURCE_CONTROL_VERSION_META_KEY,
    String((Number.isFinite(current) ? current : 0) + 1)
  );
}

/** Persist a config row + merge any provided secrets into its instance-scoped
 * credential, then bump the version and rebuild the registry. Shared by create/update.
 * `existing` is null on create (a fresh id + credential); non-null on update (same id,
 * merged secret blob so a partial update keeps unchanged secrets). */
async function writeProviderConfig(
  ctx: ServiceContext,
  id: string,
  req: PutSourceControlProviderRequest,
  existing: SourceControlProviderConfigRow | null,
  action: "create" | "update"
): Promise<ServiceResult<SourceControlProviderConfigDto>> {
  const providedSecrets = pickSecrets(req);
  const hasNewSecrets = Object.keys(providedSecrets).length > 0;
  if (hasNewSecrets && ctx.secretKey === undefined) {
    return fail({
      kind: "conflict",
      message: "provider secrets cannot be stored (set FW_SECRET_KEY)",
      code: "providerConfig.secretKeyRequired",
    });
  }
  const at = now(ctx);
  let secretCredentialId = existing?.secretCredentialId ?? null;
  if (hasNewSecrets) {
    const merged: SecretBlob = {
      ...(await readSecretBlob(ctx, secretCredentialId)),
      ...providedSecrets,
    };
    const valueEnc = encryptSecret(ctx.secretKey!, JSON.stringify(merged));
    if (
      secretCredentialId !== null &&
      (await ctx.store.getCredential(secretCredentialId)) !== null
    ) {
      await ctx.store.updateCredentialValue(secretCredentialId, valueEnc, at);
    } else {
      secretCredentialId = ctx.genId();
      await ctx.store.createCredential({
        id: secretCredentialId,
        name: `scm-app:${id}`,
        type: "secretText",
        scopeKind: "instance",
        scopeRef: null,
        provider: "builtin",
        valueEnc,
        createdAt: at,
      });
    }
  }
  await ctx.store.upsertProviderConfig({
    id,
    provider: req.provider,
    label: req.label ?? existing?.label ?? null,
    enabled: req.enabled ?? existing?.enabled ?? true,
    appId: req.provider === "github" ? req.appId : null,
    appSlug: req.provider === "github" ? req.appSlug : null,
    clientId: req.clientId ?? null,
    baseUrl: req.baseUrl ?? null,
    secretCredentialId,
    createdAt: existing?.createdAt ?? at,
    updatedAt: at,
  });
  await bumpVersion(ctx);
  await rebuildProviderRegistry(ctx);
  await recordAudit(ctx, `sourcecontrol.provider.${action}`, id, {
    provider: req.provider,
    enabled: req.enabled ?? existing?.enabled ?? true,
    hasSecret: secretCredentialId !== null,
  }); // never the secret values
  return ok((await getProviderConfigDto(ctx, id))!);
}

/** Create a new provider app config (multiple app configurations) — mints a fresh id.
 * `provider` comes from the body; many apps of the same provider may coexist. */
export async function createProviderConfig(
  ctx: ServiceContext,
  body: unknown
): Promise<ServiceResult<SourceControlProviderConfigDto>> {
  const parsed = parseCreateSourceControlProviderRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  return writeProviderConfig(ctx, ctx.genId(), parsed.value, null, "create");
}

/** Update an existing provider app config by id. `provider` is fixed by the stored
 * row (immutable); a partial body keeps unchanged secrets. 404 if the id is unknown. */
export async function updateProviderConfig(
  ctx: ServiceContext,
  id: string,
  body: unknown
): Promise<ServiceResult<SourceControlProviderConfigDto>> {
  const existing = await ctx.store.getProviderConfig(id);
  if (existing === null) return fail({ kind: "not_found", message: `no provider config "${id}"` });
  const parsed = parsePutSourceControlProviderRequest(body, existing.provider);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  return writeProviderConfig(ctx, id, parsed.value, existing, "update");
}

/**
 * Test a provider app config's credentials (admin "test connection"): resolve
 * the config's decrypted secrets, build its adapter via the injected factory, and call
 * the adapter's app-level credential check. GitHub verifies for real (App JWT → GET /app);
 * providers without `verifyAppCredentials` (GitLab OAuth, fake) report the test as
 * unsupported. Never returns or logs secret material.
 */
export async function testProviderConfig(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<SourceControlProviderTestDto>> {
  const row = await ctx.store.getProviderConfig(id);
  if (row === null) return fail({ kind: "not_found", message: `no provider config "${id}"` });
  if (row.secretCredentialId === null) return ok({ ok: false, detail: "not configured" });
  const factory = (ctx.providerFactories ?? {})[row.provider];
  if (factory === undefined) return ok({ ok: false, detail: "provider not available" });
  let adapter: SourceControlProvider | null;
  try {
    adapter = factory(await resolveProviderAppConfig(ctx, row));
  } catch {
    adapter = null;
  }
  if (adapter === null) return ok({ ok: false, detail: "insufficient config" });
  if (adapter.verifyAppCredentials === undefined) {
    return ok({ ok: false, detail: "connection test not supported for this provider" });
  }
  try {
    const res = await adapter.verifyAppCredentials();
    return ok({ ok: res.ok, detail: res.detail ?? null });
  } catch {
    return ok({ ok: false, detail: "connection test failed" });
  }
}

/** Remove a provider app config + its secret credential, bump the version, and rebuild. */
export async function deleteProviderConfig(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<{ deleted: boolean }>> {
  const existing = await ctx.store.getProviderConfig(id);
  const deleted = await ctx.store.deleteProviderConfig(id);
  if (existing?.secretCredentialId != null)
    await ctx.store.deleteCredential(existing.secretCredentialId);
  if (deleted) {
    await bumpVersion(ctx);
    await rebuildProviderRegistry(ctx);
    await recordAudit(ctx, "sourcecontrol.provider.delete", id);
  }
  return ok({ deleted });
}
