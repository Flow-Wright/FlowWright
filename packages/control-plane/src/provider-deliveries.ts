/**
 * Provider webhook delivery diagnostics.
 *
 * defines the durable delivery record and the operator read/retry surface;
 * signature-verified ingestion and asynchronous processing land in. Records
 * never include signatures, tokens, or full payloads — only redacted metadata.
 */
import type { ProviderDeliveryDto } from "@flowwright/api-contract";
import type { ProviderDeliveryRow } from "@flowwright/runtime";
import {
  recordAudit,
  type ServiceContext,
  type ServiceError,
  type ServiceResult,
} from "./services/index.js";
import { ok, fail } from "./services/index.js";
import {
  getWorkspaceAccess,
  authorizeWorkspaceAction,
  type ResourceActor,
} from "./workspace-access.js";
import { processDelivery } from "./source-control/webhook-ingest.js";


function toDeliveryDto(row: ProviderDeliveryRow): ProviderDeliveryDto {
  return {
    id: row.id,
    installationId: row.installationId,
    provider: row.provider,
    providerDeliveryId: row.providerDeliveryId,
    eventType: row.eventType,
    signatureValid: row.signatureValid,
    status: row.status as ProviderDeliveryDto["status"],
    receivedAt: row.receivedAt,
    processedAt: row.processedAt,
    attemptCount: row.attemptCount,
    lastError: row.lastError,
  };
}

/** Recent deliveries for a workspace's installations (member-readable). */
export async function listWorkspaceDeliveries(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  opts?: { limit?: number; before?: number }
): Promise<ServiceResult<ProviderDeliveryDto[]>> {
  const access = await getWorkspaceAccess(ctx, actor, workspaceId);
  if (!access.ok) return access;
  const limit =
    opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(Math.floor(opts.limit), 200)
      : 50;
  const rows = await ctx.store.listWorkspaceDeliveries(workspaceId, {
    limit,
    ...(opts?.before !== undefined ? { before: opts.before } : {}),
  });
  return ok(rows.map(toDeliveryDto));
}

/** Re-process an eligible failed delivery (workspace-admin): reset it to
 * `received` and re-drive it through the webhook processor from its stored event. */
export async function retryDelivery(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  deliveryId: string
): Promise<ServiceResult<ProviderDeliveryDto>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    actor,
    workspaceId,
    "manageIntegrations"
  );
  if (!access.ok) return access;
  const row = await ctx.store.getProviderDelivery(deliveryId);
  if (row === null)
    return fail({
      kind: "not_found",
      message: "delivery not found",
      code: "deliveries.notFound",
    });
  // Ownership: the delivery must belong to an installation in this workspace.
  const installation =
    row.installationId !== null
      ? await ctx.store.getProviderInstallation(row.installationId)
      : null;
  if (installation === null || installation.workspaceId !== workspaceId)
    return fail({
      kind: "not_found",
      message: "delivery not found",
      code: "deliveries.notFound",
    });
  if (row.status !== "failed")
    return fail({
      kind: "conflict",
      message: "only failed deliveries can be retried",
      code: "deliveries.onlyFailedRetry",
    });
  await ctx.store.updateProviderDeliveryStatus(deliveryId, {
    status: "received",
    processedAt: null,
    attemptCount: row.attemptCount,
    lastError: null,
  });
  await recordAudit(
    ctx,
    "provider.delivery.retry",
    deliveryId,
    { provider: row.provider },
    workspaceId
  );
  await processDelivery(ctx, deliveryId);
  const updated = await ctx.store.getProviderDelivery(deliveryId);
  return ok(toDeliveryDto(updated!));
}

/** Replay any stored delivery: re-process it from its persisted event
 * regardless of current status (a controlled recovery tool, not just for `failed`).
 * Idempotent — the run-level delivery-id guard prevents a duplicate run. */
export async function replayDelivery(
  ctx: ServiceContext,
  actor: ResourceActor,
  workspaceId: string,
  deliveryId: string
): Promise<ServiceResult<ProviderDeliveryDto>> {
  const access = await authorizeWorkspaceAction(
    ctx,
    actor,
    workspaceId,
    "manageIntegrations"
  );
  if (!access.ok) return access;
  const row = await ctx.store.getProviderDelivery(deliveryId);
  if (row === null)
    return fail({
      kind: "not_found",
      message: "delivery not found",
      code: "deliveries.notFound",
    });
  const installation =
    row.installationId !== null
      ? await ctx.store.getProviderInstallation(row.installationId)
      : null;
  if (installation === null || installation.workspaceId !== workspaceId)
    return fail({
      kind: "not_found",
      message: "delivery not found",
      code: "deliveries.notFound",
    });
  if (row.event === null)
    return fail({
      kind: "conflict",
      message: "delivery has no stored event to replay",
      code: "deliveries.noStoredEvent",
    });
  await ctx.store.updateProviderDeliveryStatus(deliveryId, {
    status: "received",
    processedAt: null,
    attemptCount: row.attemptCount,
    lastError: null,
  });
  await recordAudit(
    ctx,
    "provider.delivery.replay",
    deliveryId,
    { provider: row.provider },
    workspaceId
  );
  await processDelivery(ctx, deliveryId);
  const updated = await ctx.store.getProviderDelivery(deliveryId);
  return ok(toDeliveryDto(updated!));
}
