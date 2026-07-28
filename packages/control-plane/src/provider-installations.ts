/**
 * Workspace-scoped source-control provider installation services.
 *
 * Every function authorizes the caller against the workspace first
 * (`manageIntegrations` for mutations, membership for reads), mutates the store,
 * then records an audit event tagged with the workspace id. Installations store
 * only credential references — never secrets — and API DTOs never surface them.
 */
import type {
  PageDto,
  ProviderDto,
  ProviderInstallationDto,
  ProviderRepositoryDto,
} from "@flowwright/api-contract";
import type { ProviderInstallationRow } from "@flowwright/runtime";
import { newSecretToken } from "./ids.js";
import { encodeCursor, decodeCursor } from "./cursor.js";
import {
  recordAudit,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "./services/index.js";
import { ok, fail } from "./services/index.js";
import {
  authorizeInstallationAction,
  authorizeWorkspaceAction,
  getWorkspaceAccess,
  systemActor,
  type ResourceActor,
} from "./workspace-access.js";
import {
  signInstallState,
  verifyInstallState,
} from "./source-control/install-state.js";
import {
  resolveInstallationAuth,
  storeInstallationCredentials,
} from "./source-control/installation-auth.js";
import type {
  InstallationAuth,
  InstallationCallback,
  SourceControlProviderRegistry,
} from "./source-control/provider-adapter.js";
import { ensureWorkspaceForOrg } from "./workspaces.js";
import { scanEligible, scanInstallation } from "./source-control/repository-scan.js";
import { memberSyncEligible, syncInstallationMembers } from "./source-control/member-sync-reconciler.js";

/** Auto-onboarding intent for a connect: create-or-reuse a workspace for the
 * org and scan its repos for the pipeline file. `grantUserId` is granted workspace_admin. */
export interface OnboardOptions {
  autoScan?: boolean;
  pipelinePath?: string;
  branchFilter?: string;
  grantUserId?: string;
}

/** How long a signed install-state token is valid (browser round-trip window). */
const INSTALL_STATE_TTL_MS = 10 * 60 * 1000;

function actorId(actor: ResourceActor): string {
  return actor.kind === "user" ? actor.principal.id : actor.actor;
}

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

function registryOf(ctx: ServiceContext): SourceControlProviderRegistry | null {
  return ctx.providerRegistry ?? null;
}

async function toInstallationDto(
  ctx: ServiceContext,
  row: ProviderInstallationRow
): Promise<ProviderInstallationDto> {
  const repositoryCount = await ctx.store.countInstallationRepositories(row.id);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    provider: row.provider,
    configId: row.configId,
    accountLogin: row.accountLogin,
    accountType: row.accountType,
    avatarUrl: row.avatarUrl,
    baseUrl: row.baseUrl,
    state: row.state as ProviderInstallationDto["state"],
    permissions: row.permissions,
    repositorySelection: row.repositorySelection,
    repositoryCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastSyncAt: row.lastSyncAt,
    autoScanEnabled: row.autoScanEnabled,
    pipelinePath: row.pipelinePath,
    lastScanAt: row.lastScanAt,
    discoverPullRequests: row.discoverPullRequests,
    syncMembers: row.syncMembers,
  };
}

/** The provider *apps* available to connect (multiple app configurations: many per provider,
 * each addressed by its config id + admin label), with their capabilities. */
export async function listProviders(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string
): Promise<ServiceResult<ProviderDto[]>> {
  const access = await getWorkspaceAccess(ctx, actor, workspaceId);
  if (!access.ok) return access;
  const registry = registryOf(ctx);
  const labels = new Map(
    (await ctx.store.listProviderConfigs()).map((c) => [c.id, c.label])
  );
  const providers = (registry?.entries() ?? []).map(({ id, provider }) => ({
    id,
    provider: provider.name,
    label: labels.get(id) ?? null,
    displayName: provider.displayName,
    capabilities: provider.capabilities(),
  }));
  return ok(providers);
}

/** All installations connected to a workspace (member-readable). */
export async function listWorkspaceInstallations(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string
): Promise<ServiceResult<ProviderInstallationDto[]>> {
  const access = await getWorkspaceAccess(ctx, actor, workspaceId);
  if (!access.ok) return access;
  const rows = await ctx.store.listWorkspaceInstallations(workspaceId);
  return ok(await Promise.all(rows.map((r) => toInstallationDto(ctx, r))));
}

/** One installation (member-readable). */
export async function getInstallation(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  installationId: string
): Promise<ServiceResult<ProviderInstallationDto>> {
  const access = await getWorkspaceAccess(ctx, actor, workspaceId);
  if (!access.ok) return access;
  const row = await ctx.store.getProviderInstallation(installationId);
  if (row === null || row.workspaceId !== workspaceId)
    return fail({
      kind: "not_found",
      message: "installation not found",
      code: "installations.notFound",
    });
  return ok(await toInstallationDto(ctx, row));
}

/** Connect a provider installation to a workspace (admin-only). Direct providers
 * resolve the supplied installation id; browser-based providers use an OAuth/App
 * callback. */
export async function connectInstallation(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  configId: string,
  input: InstallationCallback,
  onboard?: OnboardOptions
): Promise<ServiceResult<ProviderInstallationDto>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    actor,
    workspaceId,
    "manageIntegrations"
  );
  if (!access.ok) return access;
  const registry = registryOf(ctx);
  if (registry === null || !registry.has(configId)) {
    return fail({
      kind: "invalid",
      message: `unknown provider config: ${configId}`,
      code: "installations.unknownProvider",
      params: { provider: configId },
    });
  }
  const adapter = registry.get(configId);
  // The adapter's name is the provider *type* (multiple app configurations: `configId` keys
  // the app; `provider` classifies it — persisted on the row and used for dedup/audit).
  const provider = adapter.name;

  let normalized;
  try {
    normalized = await adapter.completeInstallation(input);
  } catch (e) {
    return fail({
      kind: "invalid",
      message: e instanceof Error ? e.message : "installation failed",
    });
  }

  // Auto-onboarding: connecting an org creates-or-reuses a workspace named
  // after it and binds the installation there, rather than the passed workspace.
  // Org installs onboard automatically; the explicit `onboard.autoScan` opt-in is
  // kept for the manual/fake connect path. Personal accounts never onboard.
  const autoScan =
    (normalized.accountType === "organization" || onboard?.autoScan === true) &&
    adapter.capabilities().fileDiscovery;
  let effectiveWorkspaceId = workspaceId;
  if (autoScan) {
    const orgWs = await ensureWorkspaceForOrg(ctx, {
      orgLogin: normalized.accountLogin,
      ...(onboard?.grantUserId !== undefined
        ? { grantUserId: onboard.grantUserId }
        : {}),
    });
    effectiveWorkspaceId = orgWs.id;
  }

  // Reject a second installation of the same provider identity in this workspace.
  const existing = (
    await ctx.store.listWorkspaceInstallations(effectiveWorkspaceId)
  ).find(
    (i) =>
      i.provider === provider &&
      i.providerInstallationId === normalized.providerInstallationId &&
      (i.baseUrl ?? "") === (normalized.baseUrl ?? "")
  );
  if (existing !== undefined) {
    return fail({
      kind: "conflict",
      message: "installation already connected to this workspace",
      code: "installations.alreadyConnectedToWorkspace",
    });
  }

  const id = ctx.genId();
  const at = now(ctx);

  // Persist any per-installation auth the adapter returned (GitLab OAuth
  // tokens). FlowWright generates the webhook secret when the provider needs one
  // and did not supply it, so an operator can configure the provider's webhooks.
  // Instance-auth providers (GitHub) return no credentials → no references stored.
  let credentialRefs: {
    credentialId: string | null;
    webhookSecretCredentialId: string | null;
  } = { credentialId: null, webhookSecretCredentialId: null };
  if (normalized.credentials !== undefined) {
    const creds = { ...normalized.credentials };
    if (creds.webhookSecret === undefined)
      creds.webhookSecret = newSecretToken("", 24, "base64url");
    try {
      credentialRefs = await storeInstallationCredentials(ctx, {
        workspaceId: effectiveWorkspaceId,
        provider,
        configId,
        providerInstallationId: normalized.providerInstallationId,
        credentials: creds,
      });
    } catch (e) {
      return fail({
        kind: "invalid",
        message:
          e instanceof Error
            ? e.message
            : "could not store provider credentials",
      });
    }
  }

  try {
    await ctx.store.createProviderInstallation({
      id,
      workspaceId: effectiveWorkspaceId,
      provider,
      configId,
      providerInstallationId: normalized.providerInstallationId,
      accountId: normalized.accountId,
      accountLogin: normalized.accountLogin,
      accountType: normalized.accountType,
      avatarUrl: normalized.avatarUrl ?? null,
      baseUrl: normalized.baseUrl,
      state: "active",
      permissions: normalized.permissions,
      repositorySelection: normalized.repositorySelection,
      credentialId: credentialRefs.credentialId,
      webhookSecretCredentialId: credentialRefs.webhookSecretCredentialId,
      createdBy: actor.kind === "user" ? actor.principal.id : actor.actor,
      createdAt: at,
      ...(autoScan
        ? {
            autoScanEnabled: true,
            pipelinePath: onboard?.pipelinePath ?? null,
            branchFilter: onboard?.branchFilter ?? null,
          }
        : {}),
    });
  } catch {
    // Unique index (provider, base_url, provider_installation_id) → already connected elsewhere.
    return fail({
      kind: "conflict",
      message: "installation already connected",
      code: "installations.alreadyConnected",
    });
  }
  await recordAudit(
    ctx,
    "provider.installation.create",
    id,
    {
      provider,
      account: normalized.accountLogin,
      ...(autoScan ? { autoScan: true } : {}),
    },
    effectiveWorkspaceId
  );

  // Initial repository sync (best-effort; a failure leaves the installation active but unsynced).
  const inst = await ctx.store.getProviderInstallation(id);
  await syncRepositories(
    ctx,
    registry,
    id,
    configId,
    normalized.providerInstallationId,
    normalized.baseUrl,
    inst !== null ? await resolveInstallationAuth(ctx, inst) : undefined
  );

  // Auto-onboarding: scan the freshly-synced repos and create branch-projects (best-effort).
  if (autoScan) {
    try {
      await scanInstallation(ctx, id);
    } catch {
      /* a scan failure leaves the installation connected + synced; the reconciler retries */
    }
  }

  const row = await ctx.store.getProviderInstallation(id);
  return ok(await toInstallationDto(ctx, row!));
}

/** Re-discover repositories for an installation (admin-only). */
export async function syncInstallation(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  installationId: string
): Promise<ServiceResult<ProviderInstallationDto>> {
  const authz = await authorizeInstallationAction(
    ctx,
    actor,
    installationId,
    "manageIntegrations",
    workspaceId
  );
  if (!authz.ok) return authz;
  const registry = registryOf(ctx);
  if (registry === null || !registry.has(authz.value.installation.configId)) {
    return fail({
      kind: "invalid",
      message: "provider unavailable",
      code: "installations.providerUnavailable",
    });
  }
  const inst = authz.value.installation;
  await syncRepositories(
    ctx,
    registry,
    inst.id,
    inst.configId,
    inst.providerInstallationId,
    inst.baseUrl,
    await resolveInstallationAuth(ctx, inst)
  );
  await recordAudit(
    ctx,
    "provider.installation.sync",
    inst.id,
    { provider: inst.provider },
    workspaceId
  );
  const row = await ctx.store.getProviderInstallation(installationId);
  return ok(await toInstallationDto(ctx, row!));
}

/** Update an installation's auto-onboarding scan config (admin). */
export async function setInstallationScan(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  installationId: string,
  body: {
    autoScanEnabled: boolean;
    pipelinePath?: string | null;
    branchFilter?: string | null;
    discoverPullRequests?: boolean;
    syncMembers?: boolean;
  }
): Promise<ServiceResult<ProviderInstallationDto>> {
  const authz = await authorizeInstallationAction(
    ctx,
    actor,
    installationId,
    "manageIntegrations",
    workspaceId
  );
  if (!authz.ok) return authz;
  await ctx.store.setProviderInstallationScan(installationId, {
    autoScanEnabled: body.autoScanEnabled,
    pipelinePath: body.pipelinePath ?? null,
    // Absent means "leave it alone"; only an explicit null clears it. The scan
    // toggles send just the flag they changed, and coercing the absent field to
    // null silently wiped a filter that has no UI to restore it.
    branchFilter: body.branchFilter === undefined ? authz.value.installation.branchFilter : body.branchFilter,
    ...(body.discoverPullRequests !== undefined ? { discoverPullRequests: body.discoverPullRequests } : {}),
    ...(body.syncMembers !== undefined ? { syncMembers: body.syncMembers } : {}),
    updatedAt: now(ctx),
  });
  await recordAudit(
    ctx,
    "provider.installation.scan_config",
    installationId,
    { autoScanEnabled: body.autoScanEnabled, discoverPullRequests: body.discoverPullRequests, syncMembers: body.syncMembers },
    workspaceId
  );
  const row = await ctx.store.getProviderInstallation(installationId);
  // Turning discovery/sync on takes effect immediately (best-effort); the reconcilers
  // then keep them converged.
  if (row !== null) {
    if (body.discoverPullRequests === true && scanEligible(ctx, row)) {
      try { await scanInstallation(ctx, installationId); } catch { /* reconciler retries */ }
    }
    if (body.syncMembers === true && memberSyncEligible(ctx, row)) {
      try { await syncInstallationMembers(ctx, installationId); } catch { /* reconciler retries */ }
    }
  }
  return ok(await toInstallationDto(ctx, row!));
}

/** Re-run the auto-onboarding scan for an installation (admin). Syncs repos
 * first so newly-added repos are considered, then reconciles branch-projects. */
export async function rescanInstallation(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  installationId: string
): Promise<
  ServiceResult<{
    created: number;
    archived: number;
    skipped: number;
    warnings: string[];
  }>
> {
  const authz = await authorizeInstallationAction(
    ctx,
    actor,
    installationId,
    "manageIntegrations",
    workspaceId
  );
  if (!authz.ok) return authz;
  const inst = authz.value.installation;
  const registry = registryOf(ctx);
  if (registry !== null && registry.has(inst.configId)) {
    await syncRepositories(
      ctx,
      registry,
      inst.id,
      inst.configId,
      inst.providerInstallationId,
      inst.baseUrl,
      await resolveInstallationAuth(ctx, inst)
    );
  }
  const report = await scanInstallation(ctx, installationId);
  return ok({
    created: report.created,
    archived: report.archived,
    skipped: report.skipped,
    warnings: report.warnings,
  });
}

/** Re-run org-member→workspace-member sync for an installation (admin). */
export async function resyncInstallationMembers(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  installationId: string
): Promise<ServiceResult<{ mapped: number; unmatched: number; removed: number; warnings: string[] }>> {
  const authz = await authorizeInstallationAction(ctx, actor, installationId, "manageIntegrations", workspaceId);
  if (!authz.ok) return authz;
  const report = await syncInstallationMembers(ctx, installationId);
  return ok({ mapped: report.mapped, unmatched: report.unmatched, removed: report.removed, warnings: report.warnings });
}

/** Disconnect an installation (admin-only): revoke at the provider where
 * supported, then delete the local record + its discovered repositories. */
export async function disconnectInstallation(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  installationId: string
): Promise<ServiceResult<{ id: string }>> {
  const authz = await authorizeInstallationAction(
    ctx,
    actor,
    installationId,
    "manageIntegrations",
    workspaceId
  );
  if (!authz.ok) return authz;
  const inst = authz.value.installation;
  const registry = registryOf(ctx);
  if (registry !== null && registry.has(inst.configId)) {
    try {
      await registry
        .get(inst.configId)
        .revokeInstallation(
          inst.providerInstallationId,
          inst.baseUrl,
          await resolveInstallationAuth(ctx, inst)
        );
    } catch {
      /* best-effort; local references are always removed below */
    }
  }
  // Delete the installation's stored credential references, then its local record.
  if (inst.credentialId !== null)
    await ctx.store.deleteCredential(inst.credentialId);
  if (inst.webhookSecretCredentialId !== null)
    await ctx.store.deleteCredential(inst.webhookSecretCredentialId);
  // Disable dependent links: their triggers stop firing once the installation is gone.
  await ctx.store.deleteProviderInstallation(installationId);
  await recordAudit(
    ctx,
    "provider.installation.revoke",
    installationId,
    { provider: inst.provider },
    workspaceId
  );
  return ok({ id: installationId });
}

/** Repositories discovered for an installation (member-readable), paginated. The
 * cursor is a simple numeric offset. */
export async function listInstallationRepositories(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  installationId: string,
  opts?: { query?: string; cursor?: string; limit?: number }
): Promise<ServiceResult<PageDto<ProviderRepositoryDto>>> {
  const access = await getWorkspaceAccess(ctx, actor, workspaceId);
  if (!access.ok) return access;
  const inst = await ctx.store.getProviderInstallation(installationId);
  if (inst === null || inst.workspaceId !== workspaceId)
    return fail({
      kind: "not_found",
      message: "installation not found",
      code: "installations.notFound",
    });
  const limit =
    opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(Math.floor(opts.limit), 100)
      : 50;
  const cursorPayload = decodeCursor(opts?.cursor);
  const offset = cursorPayload !== null && /^\d+$/.test(cursorPayload) ? Number(cursorPayload) : 0;
  const rows = await ctx.store.listInstallationRepositories(installationId, {
    ...(opts?.query !== undefined ? { query: opts.query } : {}),
    limit: limit + 1,
    offset,
  });
  const hasMore = rows.length > limit;
  const items: ProviderRepositoryDto[] = rows.slice(0, limit).map((r) => ({
    providerRepositoryId: r.providerRepositoryId,
    owner: r.owner,
    name: r.name,
    fullName: r.fullName,
    cloneUrl: r.cloneUrl,
    webUrl: r.webUrl,
    defaultBranch: r.defaultBranch,
    visibility: r.visibility,
    archived: r.archived,
  }));
  return ok({ items, nextCursor: hasMore ? encodeCursor(String(offset + limit)) : null });
}

/** Discover and persist an installation's repositories; reused by the
 * reconciler). Marks the installation degraded on a listing failure. */
export async function syncRepositories(
  ctx: ServiceContext,
  registry: SourceControlProviderRegistry,
  installationId: string,
  configId: string,
  providerInstallationId: string,
  baseUrl: string | null,
  auth?: InstallationAuth
): Promise<void> {
  const adapter = registry.get(configId);
  const collected: Parameters<typeof ctx.store.syncProviderRepositories>[1] =
    [];
  let cursor: string | undefined;
  // Bounded, resumable pagination.
  for (let page = 0; page < 100; page++) {
    let result;
    try {
      result = await adapter.listRepositories(
        providerInstallationId,
        baseUrl,
        cursor,
        auth
      );
    } catch {
      await ctx.store.setProviderInstallationState(
        installationId,
        "degraded",
        now(ctx)
      );
      return;
    }
    for (const r of result.repositories) {
      collected.push({
        id: ctx.genId(),
        providerRepositoryId: r.providerRepositoryId,
        owner: r.owner,
        name: r.name,
        fullName: r.fullName,
        cloneUrl: r.cloneUrl,
        webUrl: r.webUrl,
        defaultBranch: r.defaultBranch,
        visibility: r.visibility,
        archived: r.archived,
        metadata: r.metadata,
      });
    }
    if (result.nextCursor === null) break;
    cursor = result.nextCursor;
  }
  await ctx.store.syncProviderRepositories(installationId, collected, now(ctx));
  await ctx.store.touchProviderInstallationSync(installationId, now(ctx));
}

// ── Browser install flow: signed-state redirect + public callback ──

/** Begin a redirect-based install (admin): sign a short-lived, workspace+actor-
 * bound state and return the provider's install URL to send the browser to. */
export async function beginInstall(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  configId: string,
  onboard?: { autoScan?: boolean; pipelinePath?: string; branchFilter?: string }
): Promise<ServiceResult<{ url: string }>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    actor,
    workspaceId,
    "manageIntegrations"
  );
  if (!access.ok) return access;
  if (ctx.secretKey === undefined) {
    return fail({
      kind: "invalid",
      message: "install flow requires a configured secret key",
      code: "installations.secretKeyRequired",
    });
  }
  const registry = registryOf(ctx);
  if (registry === null || !registry.has(configId)) {
    return fail({
      kind: "invalid",
      message: `unknown provider config: ${configId}`,
      code: "installations.unknownProvider",
      params: { provider: configId },
    });
  }
  const adapter = registry.get(configId);
  const provider = adapter.name;
  const state = signInstallState(ctx.secretKey, {
    workspaceId,
    actorId: actorId(actor),
    provider,
    configId,
    exp: now(ctx) + INSTALL_STATE_TTL_MS,
    nonce: newSecretToken("", 9, "base64url"),
    ...(onboard?.autoScan === true ? { autoScan: true } : {}),
    ...(onboard?.pipelinePath !== undefined
      ? { pipelinePath: onboard.pipelinePath }
      : {}),
    ...(onboard?.branchFilter !== undefined
      ? { branchFilter: onboard.branchFilter }
      : {}),
  });
  const url = adapter.installUrl?.(state) ?? null;
  if (url === null) {
    return fail({
      kind: "invalid",
      message: `${provider} has no redirect install; use the direct install route`,
      code: "installations.noRedirectInstall",
      params: { provider },
    });
  }
  return ok({ url });
}

/** Begin a redirect install from the *instance* admin shell (no workspace context).
 * Seeds `beginInstall` with the Default workspace — for an org account the install
 * onboards into a workspace named after the org and rebinds there, so the seed is
 * only a fallback for personal accounts. The caller is an instance admin, who holds
 * `manageIntegrations` on any workspace. */
export async function beginInstallForInstance(
  ctx: ServiceContext,
  actor: ResourceActor,
  configId: string,
  onboard?: { pipelinePath?: string; branchFilter?: string }
): Promise<ServiceResult<{ url: string }>> {
  const seed =
    (await ctx.store.getWorkspaceBySlug("default")) ??
    (await ctx.store.listWorkspaces())[0];
  if (seed === undefined) {
    return fail({
      kind: "invalid",
      message: "no workspace to seed the install",
      code: "installations.noSeedWorkspace",
    });
  }
  return beginInstall(ctx, actor, seed.id, configId, { autoScan: true, ...onboard });
}

/** Complete a redirect install from the provider callback: verify the signed
 * state (binds workspace + actor + expiry), then connect the installation as a
 * trusted system actor. Returns the workspace slug for the browser redirect. */
export async function completeInstallCallback(
  ctx: ServiceContext,
  input: {
    provider: string;
    /** App config from the callback path (multiple app configurations); defaults to provider. */
    configId?: string;
    installationId?: string;
    code?: string;
    state: string;
  }
): Promise<ServiceResult<{ workspaceId: string; slug: string }>> {
  if (ctx.secretKey === undefined) {
    return fail({
      kind: "invalid",
      message: "install flow requires a configured secret key",
      code: "installations.secretKeyRequired",
    });
  }
  const payload = verifyInstallState(ctx.secretKey, input.state, now(ctx));
  if (payload === null)
    return fail({
      kind: "unauthorized",
      message: "invalid or expired install state",
      code: "installations.invalidState",
    });
  if (payload.provider !== input.provider) {
    return fail({
      kind: "unauthorized",
      message: "install state does not match provider",
      code: "installations.stateProviderMismatch",
    });
  }
  // The app config is taken from the signed state (authoritative); if the callback
  // path also carried one it must agree (multiple app configurations).
  const configId = payload.configId ?? payload.provider;
  if (input.configId !== undefined && input.configId !== configId) {
    return fail({
      kind: "unauthorized",
      message: "install state does not match provider config",
      code: "installations.stateProviderMismatch",
    });
  }
  // Single-use: a replayed callback with the same signed state is rejected.
  if (!(await ctx.store.consumeInstallStateNonce(payload.nonce, payload.exp))) {
    return fail({
      kind: "unauthorized",
      message: "install state already used",
      code: "installations.stateAlreadyUsed",
    });
  }
  const workspace = await ctx.store.getWorkspace(payload.workspaceId);
  if (workspace === null)
    return fail({
      kind: "not_found",
      message: "workspace not found",
      code: "workspaces.notFound",
    });
  // The signed state was only issued after an admin passed manageIntegrations, so
  // connect as a trusted system actor bound to that workspace. GitHub supplies an
  // installation id; GitLab (OAuth) supplies an authorization code.
  const connected = await connectInstallation(
    { ...ctx, actor: `scm-install:${payload.actorId}` },
    systemActor(`scm-install:${payload.actorId}`),
    payload.workspaceId,
    configId,
    {
      providerInstallationId: input.installationId ?? "",
      ...(input.code !== undefined ? { code: input.code } : {}),
    },
    {
      grantUserId: payload.actorId,
      ...(payload.autoScan === true ? { autoScan: true } : {}),
      ...(payload.pipelinePath !== undefined
        ? { pipelinePath: payload.pipelinePath }
        : {}),
      ...(payload.branchFilter !== undefined
        ? { branchFilter: payload.branchFilter }
        : {}),
    }
  );
  if (!connected.ok) return connected;
  // Auto-onboarding may have bound the installation to a per-org workspace; return
  // its slug so the browser lands on the right place.
  const landingWorkspaceId = connected.value.workspaceId;
  const landing =
    landingWorkspaceId !== payload.workspaceId
      ? await ctx.store.getWorkspace(landingWorkspaceId)
      : workspace;
  return ok({
    workspaceId: landingWorkspaceId,
    slug: (landing ?? workspace).slug,
  });
}
