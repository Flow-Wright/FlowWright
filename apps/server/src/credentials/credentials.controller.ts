/**
 * Credential routes on the Nest host: list metadata, create, and delete
 * first-class credentials. Reads require `credential:read`; writes require
 * `credential:write`. Stored values are never returned — only metadata. Each
 * mutation threads the caller's audit actor into the `ServiceContext`.
 */
import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, Patch, Post, Query, UnauthorizedException } from "@nestjs/common";
import {
  createCredential,
  deleteCredential,
  getCredentialDetail,
  listCredentials,
  parseRootKey,
  reencryptStoredCredentials,
  rotateCredential,
  setCredentialWorkerLabels,
  authorizeCredentialAction,
  authorizeProjectAction,
  userActor,
  type Principal,
  type ServiceContext,
} from "@flowwright/control-plane";
import { SERVICE_CTX } from "../common/tokens.js";
import { unwrap } from "../common/service-result.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";

@Controller("api/credentials")
export class CredentialsController {
  constructor(@Inject(SERVICE_CTX) private readonly ctx: ServiceContext) {}

  /** Per-request context carrying the caller's audit actor. */
  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  @Get()
  @RequirePermission("credential:read")
  async list(@Query("projectId") projectId: string | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const p = requirePrincipal(principal);
    if (projectId !== undefined && projectId !== "") unwrap(await authorizeProjectAction(this.ctx, userActor(p), projectId, "manageCredentials"));
    const scope = projectId !== undefined && projectId !== "" ? { scopeKind: "project", scopeRef: projectId } : undefined;
    const credentials = unwrap(await listCredentials(this.ctx, scope));
    if (p.role === "admin") return credentials;
    const visible = [];
    for (const credential of credentials) {
      if ((await authorizeCredentialAction(this.ctx, userActor(p), credential.id)).ok) visible.push(credential);
    }
    return visible;
  }

  @Get(":id")
  @RequirePermission("credential:read")
  async detail(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    // `list` hides a credential the caller can't act on by filtering on this same
    // predicate. Propagating the underlying 403 here would confirm the id exists
    // for exactly the rows the list omitted — a member or viewer of the owning
    // workspace, and an admin of an archived one. Detail and list answer alike.
    const access = await authorizeCredentialAction(this.ctx, userActor(requirePrincipal(principal)), id);
    if (!access.ok) throw new NotFoundException({ error: "credential not found" });
    return unwrap(await getCredentialDetail(this.ctx, id));
  }

  @Post()
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("credential:write")
  async create(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await createCredential(this.as(principal), body));
  }

  @Post(":id/rotate")
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("credential:write")
  async rotate(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await rotateCredential(this.as(principal), id, body));
  }

  @Patch(":id/worker-labels")
  @RequireStepUp()
  @RequirePermission("credential:write")
  async workerLabels(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await setCredentialWorkerLabels(this.as(principal), id, body));
  }

  @Delete(":id")
  @RequireStepUp()
  @RequirePermission("credential:write")
  async remove(@Param("id") id: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await deleteCredential(this.as(principal), id));
  }

  /**
   * Re-encrypt all built-in stored credentials & secrets under a new root key
   *. The new key is supplied in the body; after this succeeds, set
   * `FW_SECRET_KEY` to it and restart. Admin-only — back up the data dir first.
   */
  @Post("reencrypt")
  @HttpCode(200)
  @RequireStepUp()
  @RequirePermission("settings:admin")
  async reencrypt(@Body() body: { newKey?: unknown }, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    let newKey: Buffer;
    try {
      newKey = parseRootKey(typeof body?.newKey === "string" ? body.newKey : "");
    } catch {
      throw new BadRequestException({ error: "newKey must be a 32-byte root key (64 hex chars or base64)" });
    }
    return unwrap(await reencryptStoredCredentials(this.as(principal), newKey));
  }
}

function requirePrincipal(principal: Principal | null): Principal {
  if (principal === null) throw new UnauthorizedException({ error: "unauthorized" });
  return principal;
}
