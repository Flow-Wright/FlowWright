/**
 * Per-installation auth resolution.
 *
 * GitHub authenticates from an instance-level App key held by the adapter, so its
 * installations carry no credential references. GitLab (OAuth) stores a per-
 * installation access + refresh token (and a webhook secret) in the credential
 * system; this module resolves those to plaintext for the auth-needing
 * adapter calls, refreshing an expired access token on demand and re-persisting the
 * rotated refresh token. Nothing here is provider-specific — it just moves credential
 * material store → adapter, which is what keeps the core services provider-neutral.
 *
 * Refresh is serialized on the credential row via `store.withAdvisoryLock` (a
 * Postgres session lock across replicas, an in-process mutex on single-node
 * SQLite): GitLab refresh tokens are single-use, so two concurrent refreshers
 * would spend the same token and one would persist a dead one. The lock winner
 * re-reads and only refreshes if the token is still expired, so a queued caller
 * reuses the freshly rotated token instead of racing for it.
 */
import type { ProviderInstallationRow } from "@flowwright/runtime";
import { decryptSecret, encryptSecret } from "../secrets.js";
import type { ServiceContext } from "../services/index.js";
import type { InstallationAuth, InstallationCredentials } from "./provider-adapter.js";

/** The minimal context auth resolution needs — so the worker (which has no full
 * `ServiceContext`) can resolve tokens too. */
export type AuthResolveContext = Pick<ServiceContext, "store" | "secretKey" | "providerRegistry" | "now">;

const now = (ctx: AuthResolveContext): number => (ctx.now ?? Date.now)();
/** Refresh a little before actual expiry to avoid races on token boundaries. */
const REFRESH_SKEW_MS = 60_000;

interface StoredTokenBlob {
  token?: string;
  refreshToken?: string;
  expiresAt?: number;
}

/** A token needs refreshing when it carries an expiry that is at (or within the
 * skew of) now. A blob with no expiry (e.g. non-expiring tokens) never refreshes. */
function isExpired(blob: StoredTokenBlob, at: number): boolean {
  return blob.expiresAt !== undefined && blob.expiresAt - REFRESH_SKEW_MS <= at;
}

function readBlob(ctx: AuthResolveContext, valueEnc: string | null): StoredTokenBlob | null {
  if (valueEnc === null || ctx.secretKey === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(decryptSecret(ctx.secretKey, valueEnc));
    return parsed !== null && typeof parsed === "object" ? (parsed as StoredTokenBlob) : null;
  } catch {
    return null;
  }
}

/** Encrypt token material for storage (omitting undefined fields). Requires a key. */
export function encodeTokenBlob(ctx: AuthResolveContext, blob: { token?: string | undefined; refreshToken?: string | undefined; expiresAt?: number | undefined }): string {
  if (ctx.secretKey === undefined) throw new Error("secret key required to store provider credentials");
  const clean: StoredTokenBlob = {
    ...(blob.token !== undefined ? { token: blob.token } : {}),
    ...(blob.refreshToken !== undefined ? { refreshToken: blob.refreshToken } : {}),
    ...(blob.expiresAt !== undefined ? { expiresAt: blob.expiresAt } : {}),
  };
  return encryptSecret(ctx.secretKey, JSON.stringify(clean));
}

/**
 * Persist an installation's OAuth/token credentials. Creates a token
 * credential (JSON blob) and, when present, a webhook-secret credential, both
 * workspace-scoped and encrypted. Returns their ids for the installation row.
 */
export async function storeInstallationCredentials(
  ctx: ServiceContext,
  opts: { workspaceId: string; provider: string; configId?: string; providerInstallationId: string; credentials: InstallationCredentials },
): Promise<{ credentialId: string | null; webhookSecretCredentialId: string | null }> {
  const { credentials } = opts;
  const scope = opts.configId ?? opts.provider; //  multi-config: name creds per app config
  let credentialId: string | null = null;
  let webhookSecretCredentialId: string | null = null;
  const at = now(ctx);
  if (credentials.token !== undefined || credentials.refreshToken !== undefined) {
    credentialId = ctx.genId();
    await ctx.store.createCredential({
      id: credentialId,
      name: `scm:${scope}:${opts.providerInstallationId}:token`,
      type: "secretText",
      scopeKind: "workspace",
      scopeRef: opts.workspaceId,
      provider: "builtin",
      valueEnc: encodeTokenBlob(ctx, { token: credentials.token, refreshToken: credentials.refreshToken, expiresAt: credentials.expiresAt }),
      createdAt: at,
    });
  }
  if (credentials.webhookSecret !== undefined) {
    webhookSecretCredentialId = ctx.genId();
    await ctx.store.createCredential({
      id: webhookSecretCredentialId,
      name: `scm:${scope}:${opts.providerInstallationId}:webhook`,
      type: "secretText",
      scopeKind: "workspace",
      scopeRef: opts.workspaceId,
      provider: "builtin",
      valueEnc: ctx.secretKey !== undefined ? encryptSecret(ctx.secretKey, credentials.webhookSecret) : null,
      createdAt: at,
    });
  }
  return { credentialId, webhookSecretCredentialId };
}

/**
 * Resolve an installation's auth: the current access token (refreshed if
 * expired) + its webhook secret. Returns `{}` for installations with no credential
 * references (e.g. GitHub, whose adapter authenticates itself).
 */
export async function resolveInstallationAuth(ctx: AuthResolveContext, installation: ProviderInstallationRow): Promise<InstallationAuth> {
  const auth: InstallationAuth = {};

  if (installation.credentialId !== null) {
    const credentialId = installation.credentialId;
    const cred = await ctx.store.getCredential(credentialId);
    const blob = cred !== null ? readBlob(ctx, cred.valueEnc) : null;
    if (blob !== null) {
      let token = blob.token;
      const adapter = ctx.providerRegistry?.has(installation.configId) ? ctx.providerRegistry.get(installation.configId) : null;
      if (isExpired(blob, now(ctx)) && blob.refreshToken !== undefined && adapter !== null) {
        // Serialize rotation on this credential so concurrent callers (and HA
        // replicas) don't spend the single-use refresh token twice. The winner
        // re-reads under the lock and only refreshes if still expired; a queued
        // caller then finds the freshly rotated token and reuses it.
        const r = await ctx.store.withAdvisoryLock(
          `scm:cred-refresh:${credentialId}`,
          async () => {
            const fresh = readBlob(ctx, (await ctx.store.getCredential(credentialId))?.valueEnc ?? null);
            if (fresh?.token !== undefined && !isExpired(fresh, now(ctx))) return fresh.token; // a peer already rotated
            const from = fresh?.refreshToken ?? blob.refreshToken;
            if (from !== undefined) {
              try {
                const refreshed = await adapter.refreshInstallation(installation.providerInstallationId, installation.baseUrl, { token: from });
                const c = refreshed.credentials;
                if (c?.token !== undefined) {
                  await ctx.store.updateCredentialValue(credentialId, encodeTokenBlob(ctx, { token: c.token, refreshToken: c.refreshToken ?? from, expiresAt: c.expiresAt }), now(ctx));
                  return c.token;
                }
              } catch {
                /* keep the (possibly stale) token; the API call will fail and be retried */
              }
            }
            return fresh?.token ?? blob.token;
          },
          { wait: true },
        );
        if (r.ran && r.value !== undefined) token = r.value;
      }
      if (token !== undefined) auth.token = token;
    }
  }

  if (installation.webhookSecretCredentialId !== null) {
    const cred = await ctx.store.getCredential(installation.webhookSecretCredentialId);
    if (cred?.valueEnc != null && ctx.secretKey !== undefined) {
      try {
        auth.webhookSecret = decryptSecret(ctx.secretKey, cred.valueEnc);
      } catch {
        /* unreadable secret → leave undefined; verification will fail closed */
      }
    }
  }

  return auth;
}
