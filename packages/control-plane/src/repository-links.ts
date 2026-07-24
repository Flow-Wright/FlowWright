/**
 * Project ↔ provider-repository linking + trigger policy.
 *
 * A project links to exactly one repository (by immutable id) visible through an
 * installation in the project's workspace. A repository may link to at most one
 * project per workspace (rejected here and by a unique index) to keep webhook
 * routing unambiguous. The provider-neutral trigger policy lives with the link.
 */
import {
  parseRepositoryLinkRequest,
  parseTriggerPolicyRequest,
  type ProjectRepositoryLinkDto,
} from "@flowwright/api-contract";
import type { ProjectRepositoryLinkRow } from "@flowwright/runtime";
import {
  recordAudit,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "./services/index.js";
import { ok, fail } from "./services/index.js";
import {
  authorizeProjectAction,
  getWorkspaceAccess,
  type ResourceActor,
} from "./workspace-access.js";
import { asTriggerPolicy } from "./source-control/trigger-policy.js";
import { resolveInstallationAuth } from "./source-control/installation-auth.js";
import type { TemporaryCredential } from "./source-control/provider-adapter.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

async function toLinkDto(
  ctx: ServiceContext,
  row: ProjectRepositoryLinkRow
): Promise<ProjectRepositoryLinkDto> {
  const installation = await ctx.store.getProviderInstallation(
    row.installationId
  );
  const repo = await ctx.store.getProviderRepository(
    row.installationId,
    row.providerRepositoryId
  );
  return {
    projectId: row.projectId,
    workspaceId: row.workspaceId,
    installationId: row.installationId,
    provider: installation?.provider ?? "unknown",
    avatarUrl: installation?.avatarUrl ?? null,
    providerRepositoryId: row.providerRepositoryId,
    repositoryFullName: repo?.fullName ?? null,
    defaultBranch: row.defaultBranch,
    pipelinePath: row.pipelinePath,
    triggers: asTriggerPolicy(row.triggers),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The project's current repository link, or not_found. */
export async function getProjectRepositoryLink(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  projectId: string
): Promise<ServiceResult<ProjectRepositoryLinkDto>> {
  const authz = await authorizeProjectAction(
    ctx,
    actor,
    projectId,
    "read",
    workspaceId
  );
  if (!authz.ok) return authz;
  const row = await ctx.store.getProjectRepositoryLink(projectId);
  if (row === null)
    return fail({
      kind: "not_found",
      message: "repository link not found",
      code: "repositoryLinks.notFound",
    });
  return ok(await toLinkDto(ctx, row));
}

/** All repository links in a workspace (member-readable). Powers the repo-first
 * onboarding browser: which repositories are already linked to a project. */
export async function listWorkspaceRepositoryLinks(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string
): Promise<ServiceResult<ProjectRepositoryLinkDto[]>> {
  const access = await getWorkspaceAccess(ctx, actor, workspaceId);
  if (!access.ok) return access;
  const rows = await ctx.store.listWorkspaceRepositoryLinks(workspaceId);
  return ok(await Promise.all(rows.map((r) => toLinkDto(ctx, r))));
}

/** Link a project to a provider repository (workspace-admin, via manageIntegrations). */
export async function linkProjectRepository(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  projectId: string,
  body: unknown
): Promise<ServiceResult<ProjectRepositoryLinkDto>> {
  const authz = await authorizeProjectAction(
    ctx,
    actor,
    projectId,
    "manageIntegrations",
    workspaceId
  );
  if (!authz.ok) return authz;
  const parsed = parseRepositoryLinkRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const req = parsed.value;

  const installation = await ctx.store.getProviderInstallation(
    req.installationId
  );
  if (installation === null || installation.workspaceId !== workspaceId)
    return fail({
      kind: "invalid",
      message: "installation not found in this workspace",
      code: "repositoryLinks.installationNotFound",
    });
  const repo = await ctx.store.getProviderRepository(
    req.installationId,
    req.providerRepositoryId
  );
  if (repo === null)
    return fail({
      kind: "invalid",
      message: "repository not visible through this installation",
      code: "repositoryLinks.repositoryNotVisible",
    });

  // Reject linking one repository to more than one project in the workspace.
  const existing = await ctx.store.findLinkForRepository(
    req.installationId,
    req.providerRepositoryId
  );
  if (existing !== null && existing.projectId !== projectId)
    return fail({
      kind: "conflict",
      message: "repository already linked to another project",
      code: "repositoryLinks.linkedToAnotherProject",
    });
  if ((await ctx.store.getProjectRepositoryLink(projectId)) !== null)
    return fail({
      kind: "conflict",
      message: "project already linked to a repository",
      code: "repositoryLinks.projectAlreadyLinked",
    });

  const at = now(ctx);
  try {
    await ctx.store.createProjectRepositoryLink({
      projectId,
      workspaceId,
      installationId: req.installationId,
      providerRepositoryId: req.providerRepositoryId,
      defaultBranch: req.defaultBranch ?? repo.defaultBranch,
      pipelinePath: req.pipelinePath ?? authz.value.project.file,
      triggers: req.triggers ?? null,
      createdAt: at,
    });
  } catch {
    return fail({
      kind: "conflict",
      message: "repository already linked in this workspace",
      code: "repositoryLinks.alreadyLinkedInWorkspace",
    });
  }
  await recordAudit(
    ctx,
    "provider.repository.link",
    projectId,
    {
      installationId: req.installationId,
      providerRepositoryId: req.providerRepositoryId,
      provider: installation.provider,
    },
    workspaceId
  );
  const row = await ctx.store.getProjectRepositoryLink(projectId);
  return ok(await toLinkDto(ctx, row!));
}

/** Remove a project's repository link (workspace-admin). */
export async function unlinkProjectRepository(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  projectId: string
): Promise<ServiceResult<{ projectId: string }>> {
  const authz = await authorizeProjectAction(
    ctx,
    actor,
    projectId,
    "manageIntegrations",
    workspaceId
  );
  if (!authz.ok) return authz;
  const removed = await ctx.store.deleteProjectRepositoryLink(projectId);
  if (!removed)
    return fail({
      kind: "not_found",
      message: "repository link not found",
      code: "repositoryLinks.notFound",
    });
  await recordAudit(
    ctx,
    "provider.repository.unlink",
    projectId,
    undefined,
    workspaceId
  );
  return ok({ projectId });
}

/** Replace a linked project's trigger policy (workspace-admin). */
export async function setProjectTriggerPolicy(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  projectId: string,
  body: unknown
): Promise<ServiceResult<ProjectRepositoryLinkDto>> {
  const authz = await authorizeProjectAction(
    ctx,
    actor,
    projectId,
    "manageIntegrations",
    workspaceId
  );
  if (!authz.ok) return authz;
  const parsed = parseTriggerPolicyRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const updated = await ctx.store.setProjectRepositoryLinkTriggers(
    projectId,
    parsed.value,
    now(ctx)
  );
  if (!updated)
    return fail({
      kind: "not_found",
      message: "repository link not found",
      code: "repositoryLinks.notFound",
    });
  await recordAudit(
    ctx,
    "provider.trigger.update",
    projectId,
    { triggers: parsed.value },
    workspaceId
  );
  const row = await ctx.store.getProjectRepositoryLink(projectId);
  return ok(await toLinkDto(ctx, row!));
}

/**
 * Resolve a short-lived, repository-scoped, read-only checkout credential for a
 * linked project. Minted just-in-time from
 * the provider installation and **never persisted**; the caller registers it for
 * redaction and discards it after checkout.
 */
export async function resolveCheckoutCredential(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  projectId: string,
  sha?: string
): Promise<ServiceResult<TemporaryCredential>> {
  const authz = await authorizeProjectAction(
    ctx,
    actor,
    projectId,
    "read",
    workspaceId
  );
  if (!authz.ok) return authz;
  const link = await ctx.store.getProjectRepositoryLink(projectId);
  if (link === null)
    return fail({
      kind: "not_found",
      message: "repository link not found",
      code: "repositoryLinks.notFound",
    });
  const installation = await ctx.store.getProviderInstallation(
    link.installationId
  );
  if (installation === null)
    return fail({
      kind: "not_found",
      message: "installation not found",
      code: "installations.notFound",
    });
  const registry = ctx.providerRegistry ?? null;
  if (registry === null || !registry.has(installation.configId))
    return fail({
      kind: "invalid",
      message: "provider unavailable",
      code: "repositoryLinks.providerUnavailable",
    });
  try {
    const auth = await resolveInstallationAuth(ctx, installation);
    const cred = await registry
      .get(installation.configId)
      .createCheckoutCredential({
        installationId: installation.providerInstallationId,
        repositoryId: link.providerRepositoryId,
        ...(sha !== undefined ? { sha } : {}),
        auth,
      });
    return ok(cred);
  } catch (e) {
    return fail({
      kind: "invalid",
      message:
        e instanceof Error ? e.message : "could not mint checkout credential",
    });
  }
}
