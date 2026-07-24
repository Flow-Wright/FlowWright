/**
 * Framework-independent management of server-owned worker identities.
 * An identity is a durable enrollment record: a name, a token (only its SHA-256
 * hash is stored), and the **trusted labels** the server grants to whoever presents
 * the token. A worker that authenticates with it is stamped `trusted` and earns
 * those labels — which alone satisfy privileged gates (production routing,
 * credential access). Self-asserted labels never do.
 *
 * Safety rules mirror user management: the token is returned **once** (mint/rotate),
 * revocation fails closed at the next registration, and every change is audited.
 * The Nest `AdminWorkerIdentitiesController` (admin-only) and config-as-code
 * reconciliation both call these.
 */
import { newSecretToken } from "./ids.js";
import type {
  WorkerIdentityDto,
  WorkerIdentityTokenDto,
} from "@flowwright/api-contract";
import {
  parseCreateWorkerIdentityRequest,
  parseUpdateWorkerIdentityRequest,
} from "@flowwright/api-contract";
import { hashToken } from "./auth.js";
import {
  recordAudit,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "./services/index.js";
import { ok, fail } from "./services/index.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();
const newToken = (): string => newSecretToken("fww_", 24, "hex");

function toDto(i: {
  name: string;
  trustedLabels: string[];
  revoked: boolean;
  createdAt: number;
  lastSeenAt: number | null;
}): WorkerIdentityDto {
  return {
    name: i.name,
    trustedLabels: i.trustedLabels,
    revoked: i.revoked,
    createdAt: i.createdAt,
    lastSeenAt: i.lastSeenAt,
  };
}

export async function listWorkerIdentities(
  ctx: ServiceContext
): Promise<WorkerIdentityDto[]> {
  return (await ctx.store.listWorkerIdentities()).map(toDto);
}

/** Mint a new identity and return its one-time enrollment token (never re-readable). */
export async function createWorkerIdentity(
  ctx: ServiceContext,
  body: unknown
): Promise<ServiceResult<WorkerIdentityTokenDto>> {
  const parsed = parseCreateWorkerIdentityRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  if ((await ctx.store.getWorkerIdentity(parsed.value.name)) !== null) {
    return fail({
      kind: "conflict",
      message: `worker identity "${parsed.value.name}" already exists`,
      code: "workerIdentities.alreadyExists",
      params: { name: parsed.value.name },
    });
  }
  const token = newToken();
  const trustedLabels = parsed.value.trustedLabels ?? [];
  await ctx.store.upsertWorkerIdentity({
    name: parsed.value.name,
    tokenHash: hashToken(token),
    trustedLabels,
    createdAt: now(ctx),
  });
  await recordAudit(ctx, "worker.identity.create", parsed.value.name, {
    trustedLabels,
  });
  return ok({ name: parsed.value.name, trustedLabels, token });
}

/** Update an identity's trusted labels and/or revocation state. */
export async function updateWorkerIdentity(
  ctx: ServiceContext,
  name: string,
  body: unknown
): Promise<ServiceResult<WorkerIdentityDto>> {
  const parsed = parseUpdateWorkerIdentityRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const current = await ctx.store.getWorkerIdentity(name);
  if (current === null)
    return fail({
      kind: "not_found",
      message: "worker identity not found",
      code: "workerIdentities.notFound",
    });
  if (parsed.value.trustedLabels !== undefined) {
    await ctx.store.setWorkerIdentityTrustedLabels(
      name,
      parsed.value.trustedLabels
    );
    await recordAudit(ctx, "worker.identity.relabel", name, {
      trustedLabels: parsed.value.trustedLabels,
    });
  }
  if (
    parsed.value.revoked !== undefined &&
    parsed.value.revoked !== current.revoked
  ) {
    await ctx.store.setWorkerIdentityRevoked(name, parsed.value.revoked);
    await recordAudit(
      ctx,
      parsed.value.revoked
        ? "worker.identity.revoke"
        : "worker.identity.restore",
      name,
      {}
    );
  }
  const updated = await ctx.store.getWorkerIdentity(name);
  return ok(toDto(updated!));
}

/** Rotate an identity's token, invalidating the old one. Returns the new token once. */
export async function rotateWorkerIdentityToken(
  ctx: ServiceContext,
  name: string
): Promise<ServiceResult<WorkerIdentityTokenDto>> {
  const current = await ctx.store.getWorkerIdentity(name);
  if (current === null)
    return fail({
      kind: "not_found",
      message: "worker identity not found",
      code: "workerIdentities.notFound",
    });
  const token = newToken();
  await ctx.store.rotateWorkerIdentityToken(name, hashToken(token));
  await recordAudit(ctx, "worker.identity.token", name, {});
  return ok({ name, trustedLabels: current.trustedLabels, token });
}

export async function deleteWorkerIdentity(
  ctx: ServiceContext,
  name: string
): Promise<ServiceResult<{ deleted: boolean }>> {
  const current = await ctx.store.getWorkerIdentity(name);
  if (current === null)
    return fail({
      kind: "not_found",
      message: "worker identity not found",
      code: "workerIdentities.notFound",
    });
  const deleted = await ctx.store.deleteWorkerIdentity(name);
  if (deleted) await recordAudit(ctx, "worker.identity.delete", name, {});
  return ok({ deleted });
}
