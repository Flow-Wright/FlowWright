import type { WorkspaceCapabilitiesDto, WorkspaceRole } from "@flowwright/api-contract";
import type { CredentialRow, ProjectRow, ProviderInstallationRow, RunRow, WorkspaceRow } from "@flowwright/runtime";
import type { Principal } from "./auth.js";
import type { ServiceContext, ServiceError, ServiceResult } from "./services/index.js";
import { ok, fail } from "./services/index.js";

export type ResourceActor =
  | { kind: "user"; principal: Principal }
  | { kind: "system"; actor: string };

export type WorkspaceAction =
  | "read"
  | "createProject"
  | "updateProject"
  | "deleteProject"
  | "triggerRun"
  | "cancelRun"
  | "retryRun"
  | "manageCredentials"
  | "manageMembers"
  | "manageSettings"
  | "archiveWorkspace"
  | "readActivity"
  | "manageIntegrations";

export type EffectiveWorkspaceRole = WorkspaceRole | "instance_admin";

export interface WorkspaceAccess {
  workspace: WorkspaceRow;
  role: EffectiveWorkspaceRole;
  capabilities: WorkspaceCapabilitiesDto;
}


export function workspaceCapabilities(role: EffectiveWorkspaceRole, archived: boolean): WorkspaceCapabilitiesDto {
  const admin = role === "instance_admin" || role === "workspace_admin";
  const operator = admin || role === "workspace_member";
  const mutable = !archived;
  return {
    read: true,
    createProject: admin && mutable,
    updateProject: admin && mutable,
    deleteProject: admin && mutable,
    triggerRun: operator && mutable,
    cancelRun: operator && mutable,
    retryRun: operator && mutable,
    manageCredentials: admin && mutable,
    manageMembers: admin && mutable,
    manageSettings: admin && mutable,
    archiveWorkspace: admin,
    readActivity: true,
    manageIntegrations: admin && mutable,
  };
}

/** Resolve one explicit actor against a concrete workspace. System actors are
 * trusted internal callers; user actors are always membership-scoped. */
export async function getWorkspaceAccess(ctx: ServiceContext, actor: ResourceActor, workspaceId: string): Promise<ServiceResult<WorkspaceAccess>> {
  const workspace = await ctx.store.getWorkspace(workspaceId);
  if (workspace === null) return fail({ kind: "not_found", message: "workspace not found" });
  if (actor.kind === "system") {
    return ok({ workspace, role: "instance_admin", capabilities: workspaceCapabilities("instance_admin", workspace.archived) });
  }
  // A workspace-scoped service account can only ever reach its one workspace —
  // enforced before the admin bypass so scope always wins over coarse role.
  if (actor.principal.workspaceScope != null && actor.principal.workspaceScope !== workspaceId) {
    return fail({ kind: "not_found", message: "workspace not found" });
  }
  if (actor.principal.role === "admin") {
    return ok({ workspace, role: "instance_admin", capabilities: workspaceCapabilities("instance_admin", workspace.archived) });
  }
  const member = await ctx.store.getWorkspaceMember(workspaceId, actor.principal.id);
  if (member === null) return fail({ kind: "not_found", message: "workspace not found" });
  const role = member.role as WorkspaceRole;
  return ok({ workspace, role, capabilities: workspaceCapabilities(role, workspace.archived) });
}

export async function authorizeWorkspaceAction(ctx: ServiceContext, actor: ResourceActor, workspaceId: string, action: WorkspaceAction): Promise<ServiceResult<WorkspaceAccess>> {
  const access = await getWorkspaceAccess(ctx, actor, workspaceId);
  if (!access.ok) return access;
  if (!access.value.capabilities[action]) return fail({ kind: "forbidden", message: `workspace action not allowed: ${action}` });
  return access;
}

export async function authorizeProjectAction(
  ctx: ServiceContext,
  actor: ResourceActor,
  projectId: string,
  action: WorkspaceAction,
  expectedWorkspaceId?: string,
): Promise<ServiceResult<{ project: ProjectRow; access: WorkspaceAccess }>> {
  // `projectId` may be a workspace-unique slug or the opaque id. Prefer the slug
  // (scoped to the expected workspace) so pretty URLs resolve, then fall back to id.
  const project =
    (expectedWorkspaceId !== undefined ? await ctx.store.getProjectBySlug(expectedWorkspaceId, projectId) : null) ??
    (await ctx.store.getProject(projectId));
  if (project === null || (expectedWorkspaceId !== undefined && project.workspaceId !== expectedWorkspaceId)) {
    return fail({ kind: "not_found", message: "project not found" });
  }
  const access = await authorizeWorkspaceAction(ctx, actor, project.workspaceId, action);
  return access.ok ? ok({ project, access: access.value }) : access;
}

export async function authorizeRunAction(
  ctx: ServiceContext,
  actor: ResourceActor,
  runId: string,
  action: WorkspaceAction,
  expectedWorkspaceId?: string,
): Promise<ServiceResult<{ run: RunRow; access: WorkspaceAccess | null }>> {
  const run = await ctx.store.getRun(runId);
  if (run === null || (expectedWorkspaceId !== undefined && run.workspaceId !== expectedWorkspaceId)) {
    return fail({ kind: "not_found", message: "run not found" });
  }
  if (run.workspaceId === null) {
    if (actor.kind === "system" || actor.principal.role === "admin") return ok({ run, access: null });
    return fail({ kind: "not_found", message: "run not found" });
  }
  const access = await authorizeWorkspaceAction(ctx, actor, run.workspaceId, action);
  return access.ok ? ok({ run, access: access.value }) : access;
}

export async function authorizeCredentialAction(
  ctx: ServiceContext,
  actor: ResourceActor,
  credentialId: string,
): Promise<ServiceResult<{ credential: CredentialRow; access: WorkspaceAccess | null }>> {
  const credential = await ctx.store.getCredential(credentialId);
  if (credential === null) return fail({ kind: "not_found", message: "credential not found" });
  if (credential.scopeKind === "instance" || credential.scopeKind === "global") {
    if (actor.kind === "system" || actor.principal.role === "admin") return ok({ credential, access: null });
    return fail({ kind: "not_found", message: "credential not found" });
  }
  if (credential.scopeKind === "workspace" && credential.scopeRef !== null) {
    const access = await authorizeWorkspaceAction(ctx, actor, credential.scopeRef, "manageCredentials");
    return access.ok ? ok({ credential, access: access.value }) : access;
  }
  if (credential.scopeKind === "project" && credential.scopeRef !== null) {
    const project = await authorizeProjectAction(ctx, actor, credential.scopeRef, "manageCredentials");
    return project.ok ? ok({ credential, access: project.value.access }) : project;
  }
  return fail({ kind: "not_found", message: "credential not found" });
}

/** Resolve a provider installation, verify it belongs to `expectedWorkspaceId`
 * (existence-hiding on mismatch), then authorize the action on that workspace
 *. */
export async function authorizeInstallationAction(
  ctx: ServiceContext,
  actor: ResourceActor,
  installationId: string,
  action: WorkspaceAction,
  expectedWorkspaceId: string,
): Promise<ServiceResult<{ installation: ProviderInstallationRow; access: WorkspaceAccess }>> {
  const installation = await ctx.store.getProviderInstallation(installationId);
  if (installation === null || installation.workspaceId !== expectedWorkspaceId) {
    return fail({ kind: "not_found", message: "installation not found" });
  }
  const access = await authorizeWorkspaceAction(ctx, actor, installation.workspaceId, action);
  return access.ok ? ok({ installation, access: access.value }) : access;
}

export const userActor = (principal: Principal): ResourceActor => ({ kind: "user", principal });
export const systemActor = (actor: string): ResourceActor => ({ kind: "system", actor });
