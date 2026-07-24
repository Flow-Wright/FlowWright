/**
 * User OAuth account-link flow.
 *
 * Lets a signed-in user prove they own a provider (GitHub/GitLab) account so org-member
 * sync can map that provider identity to this local user. It mirrors the install flow: a
 * signed, short-lived, user-bound `state` leaves for the provider and returns on a public
 * callback that trusts the signed user id (never a raw query param) and is single-use.
 *
 * The proven identity grants **workspace** membership only (via sync) — never a login
 * credential and never server admin. Matching is by proven provider user id, so no user
 * is ever auto-created from an external list.
 */
import { newSecretToken } from "../ids.js";
import type { ExternalIdentityDto } from "@flowwright/api-contract";
import { recordAudit, type ServiceContext, type ServiceError, type ServiceResult } from "../services/index.js";
import { ok, fail } from "../services/index.js";
import { signAccountLinkState, verifyAccountLinkState } from "./install-state.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();
const ACCOUNT_LINK_STATE_TTL_MS = 10 * 60 * 1000;

function toIdentityDto(row: { configId: string; provider: string; login: string; verifiedAt: number }): ExternalIdentityDto {
  return { configId: row.configId, provider: row.provider, login: row.login, verifiedAt: row.verifiedAt };
}

/** Begin an account link: sign a short-lived user-bound state and return the provider's
 * user-OAuth authorize URL. The user must be signed in (their `userId`). */
export async function startAccountLink(ctx: ServiceContext, userId: string, configId: string): Promise<ServiceResult<{ url: string }>> {
  if (ctx.secretKey === undefined) return fail({ kind: "invalid", message: "account link requires a configured secret key", code: "accountLink.secretKeyRequired" });
  const registry = ctx.providerRegistry;
  if (registry === undefined || !registry.has(configId)) return fail({ kind: "invalid", message: `unknown provider config: ${configId}`, code: "accountLink.unknownProvider", params: { provider: configId } });
  const adapter = registry.get(configId);
  const state = signAccountLinkState(ctx.secretKey, { userId, provider: adapter.name, configId, exp: now(ctx) + ACCOUNT_LINK_STATE_TTL_MS, nonce: newSecretToken("", 9, "base64url") });
  const url = adapter.accountLinkUrl?.(state) ?? null;
  if (url === null) return fail({ kind: "invalid", message: `${adapter.name} does not support account linking`, code: "accountLink.notSupported", params: { provider: adapter.name } });
  return ok({ url });
}

/** Complete an account link from the provider callback: verify the signed state, exchange
 * the OAuth code for the acting user's provider identity, and persist it. Returns the
 * linked user id (for the browser redirect). */
export async function completeAccountLink(ctx: ServiceContext, input: { provider: string; configId?: string; code?: string; state: string }): Promise<ServiceResult<{ userId: string }>> {
  if (ctx.secretKey === undefined) return fail({ kind: "invalid", message: "account link requires a configured secret key", code: "accountLink.secretKeyRequired" });
  const payload = verifyAccountLinkState(ctx.secretKey, input.state, now(ctx));
  if (payload === null) return fail({ kind: "unauthorized", message: "invalid or expired account-link state", code: "accountLink.invalidState" });
  if (payload.provider !== input.provider) return fail({ kind: "unauthorized", message: "account-link state does not match provider", code: "accountLink.stateProviderMismatch" });
  const configId = input.configId ?? payload.configId;
  if (configId !== payload.configId) return fail({ kind: "unauthorized", message: "account-link state does not match provider config", code: "accountLink.stateProviderMismatch" });
  // Single-use: a replayed callback with the same signed state is rejected (reuses the
  // install-state nonce store).
  if (!(await ctx.store.consumeInstallStateNonce(payload.nonce, payload.exp))) return fail({ kind: "unauthorized", message: "account-link state already used", code: "accountLink.replayedState" });
  const registry = ctx.providerRegistry;
  if (registry === undefined || !registry.has(configId)) return fail({ kind: "invalid", message: `unknown provider config: ${configId}`, code: "accountLink.unknownProvider" });
  const adapter = registry.get(configId);
  if (adapter.exchangeUserOAuth === undefined) return fail({ kind: "invalid", message: `${adapter.name} does not support account linking`, code: "accountLink.notSupported" });
  let identity;
  try {
    identity = await adapter.exchangeUserOAuth(input.code ?? "", null);
  } catch (e) {
    return fail({ kind: "invalid", message: "account-link OAuth exchange failed", code: "accountLink.exchangeFailed", params: { detail: e instanceof Error ? e.message : String(e) } });
  }
  if (identity.providerUserId === "") return fail({ kind: "invalid", message: "provider returned no user identity", code: "accountLink.noIdentity" });
  await ctx.store.upsertExternalIdentity({ configId, provider: adapter.name, providerUserId: identity.providerUserId, userId: payload.userId, login: identity.login, verifiedAt: now(ctx) });
  await recordAudit({ ...ctx, actor: `user:${payload.userId}` }, "account.link", payload.userId, { provider: adapter.name, configId, login: identity.login });
  return ok({ userId: payload.userId });
}

/** The provider apps a user can link an account to (those whose adapter supports the
 * user-OAuth flow). Authenticated but not workspace-scoped — any user may link. */
export async function listLinkableProviders(ctx: ServiceContext): Promise<ServiceResult<Array<{ configId: string; provider: string; displayName: string }>>> {
  const registry = ctx.providerRegistry;
  if (registry === undefined) return ok([]);
  const linkable = registry.entries()
    .filter((e) => e.provider.accountLinkUrl !== undefined && e.provider.exchangeUserOAuth !== undefined)
    .map((e) => ({ configId: e.id, provider: e.provider.name, displayName: e.provider.displayName }));
  return ok(linkable);
}

/** A user's linked provider identities (profile page). */
export async function listUserIdentities(ctx: ServiceContext, userId: string): Promise<ServiceResult<ExternalIdentityDto[]>> {
  const rows = await ctx.store.listExternalIdentitiesForUser(userId);
  return ok(rows.map(toIdentityDto));
}

/** Unlink a user's provider identity for a config. */
export async function unlinkUserIdentity(ctx: ServiceContext, userId: string, configId: string): Promise<ServiceResult<{ removed: boolean }>> {
  const removed = await ctx.store.deleteExternalIdentity(userId, configId);
  if (removed) await recordAudit({ ...ctx, actor: `user:${userId}` }, "account.unlink", userId, { configId });
  return ok({ removed });
}
