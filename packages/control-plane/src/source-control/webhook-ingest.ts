/**
 * Durable, signature-verified provider webhook ingestion.
 *
 * The order is load-bearing for security + correctness: verify the raw-body
 * signature **before** parsing, dedup by the provider's delivery id, persist a
 * durable delivery record (with the non-sensitive normalized event) **before**
 * processing, then return 202 promptly and process inline. A crash between accept
 * and processing is recovered by the periodic reconciler (which re-drives
 * `received`/`failed` deliveries from the stored event). Duplicate deliveries and
 * re-processing never create a second run — `consumeSourceControlEvent` is
 * idempotent on the delivery id.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { json } from "../dashboard.js";
import { silentLogger, type Logger } from "../logger.js";
import type { ServiceContext } from "../services/index.js";
import { consumeSourceControlEvent } from "../provider-events.js";
import { resolveInstallationAuth } from "./installation-auth.js";
import { scanEligible, scanInstallation } from "./repository-scan.js";
import type { SourceControlEvent } from "./provider-adapter.js";

const now = (ctx: ServiceContext): number => (ctx.now ?? Date.now)();

/** Reject payloads larger than this before parsing (GitHub payloads are well under). */
const MAX_BODY_BYTES = 2_000_000;
/** Terminal-failure ceiling: the reconciler stops re-driving a `failed` delivery past this. */
export const MAX_DELIVERY_ATTEMPTS = 5;

export interface WebhookIngestDeps {
  ctx: ServiceContext;
  logger?: Logger;
}

/**
 * Handle one inbound provider webhook (framework-independent; writes the raw
 * response). Returns after durable acceptance; processing continues on the event loop.
 */
export async function ingestProviderWebhook(req: IncomingMessage, rawBody: string, res: ServerResponse, deps: WebhookIngestDeps, configId: string): Promise<void> {
  const { ctx } = deps;
  const log = deps.logger ?? silentLogger;
  const registry = ctx.providerRegistry ?? null;
  if (registry === null || !registry.has(configId)) {
    json(res, 404, { error: `provider not configured: ${configId}` });
    return;
  }
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    json(res, 413, { error: "payload too large" });
    return;
  }

  const adapter = registry.get(configId);
  // The adapter's name is the provider *type* (multiple app configurations: `configId` routes
  // the app; delivery records + normalized events are keyed/attributed by provider type).
  const provider = adapter.name;
  const request = { headers: req.headers, rawBody };

  // Per-installation webhook secret: providers whose webhook is signed with a
  // per-installation secret (GitLab) identify the repository pre-verify; resolve that
  // installation's secret before verifying. Instance-secret providers (GitHub) omit
  // `peekInstallationRef` and verify with their own configured secret.
  let peekedInstallation = null;
  let webhookSecret: string | undefined;
  const peek = adapter.peekInstallationRef?.(request) ?? null;
  if (peek?.providerRepositoryId !== undefined) {
    peekedInstallation = await ctx.store.findInstallationByRepository(configId, peek.providerRepositoryId);
    if (peekedInstallation !== null) webhookSecret = (await resolveInstallationAuth(ctx, peekedInstallation)).webhookSecret;
  }

  let verified;
  try {
    verified = await adapter.verifyWebhook(request, webhookSecret);
  } catch {
    verified = null;
  }
  if (verified === null) {
    // Never parse/process on a bad signature.
    json(res, 401, { error: "invalid signature" });
    return;
  }

  // Idempotency: a delivery id we've already accepted returns success, no new run.
  const existing = await ctx.store.getProviderDeliveryByProviderId(provider, verified.deliveryId);
  if (existing !== null) {
    json(res, 202, { duplicate: true });
    return;
  }

  const event = await adapter.normalizeEvent(verified);
  // Map to the local installation (for workspace scoping + link routing, keyed by the
  // local id). GitHub events carry the provider installation id; GitLab events don't,
  // so fall back to the pre-verify repository-resolved installation.
  let localInstallationId: string | null = null;
  let normalized = event;
  if (event !== null) {
    let inst = event.installationId !== "" ? await ctx.store.findInstallationByProviderInstallationId(configId, event.installationId) : null;
    if (inst === null) inst = peekedInstallation;
    if (inst !== null) {
      localInstallationId = inst.id;
      normalized = { ...event, installationId: inst.id };
    }
  }

  const id = ctx.genId();
  await ctx.store.insertProviderDelivery({
    id,
    installationId: localInstallationId,
    provider,
    providerDeliveryId: verified.deliveryId,
    eventType: verified.eventType,
    signatureValid: true,
    status: "received",
    receivedAt: now(ctx),
    event: normalized,
  });

  // Durable acceptance done — respond promptly, then process.
  json(res, 202, { accepted: true, deliveryId: id });
  void processDelivery(ctx, id).catch((e) => log.warn("provider.delivery.process_error", { deliveryId: id, error: e instanceof Error ? e.message : String(e) }));
}

/**
 * Process (or re-process) one stored delivery from its normalized event.
 * Idempotent: already-terminal deliveries are noops, and run creation is guarded
 * by the delivery id. Used by inline ingestion, the reconciler, and manual retry.
 */
export async function processDelivery(ctx: ServiceContext, deliveryId: string): Promise<void> {
  const delivery = await ctx.store.getProviderDelivery(deliveryId);
  if (delivery === null) return;
  if (delivery.status === "processed" || delivery.status === "skipped") return; // terminal, idempotent

  const event = delivery.event as SourceControlEvent | null;
  if (event === null || typeof event !== "object") {
    await ctx.store.updateProviderDeliveryStatus(deliveryId, { status: "skipped", processedAt: now(ctx), attemptCount: delivery.attemptCount + 1, lastError: "unsupported or unparseable event" });
    return;
  }
  // Auto-onboarding: a push may add/remove the pipeline file on its branch.
  // Re-evaluate that (repo, branch) BEFORE run routing so a newly-qualifying branch has
  // its project (and gets this push's first run), and a removed file/deleted branch
  // archives it. Best-effort — never blocks run triggering.
  if (event.type === "push") {
    const installation = await ctx.store.getProviderInstallation(event.installationId);
    const branch = event.branch ?? event.ref.replace(/^refs\/heads\//, "");
    if (installation !== null && branch !== "" && scanEligible(ctx, installation)) {
      try { await scanInstallation(ctx, event.installationId, { repositoryId: event.repositoryId, branch }); } catch { /* best-effort */ }
    }
  } else if (event.type === "pull_request" && event.changeNumber !== undefined) {
    // Per-PR onboarding: re-evaluate just this PR so a newly-opened one gets its
    // project (and this event's first run) and a closed PR archives it.
    const installation = await ctx.store.getProviderInstallation(event.installationId);
    if (installation !== null && scanEligible(ctx, installation)) {
      try { await scanInstallation(ctx, event.installationId, { repositoryId: event.repositoryId, changeNumber: event.changeNumber }); } catch { /* best-effort */ }
    }
  }

  try {
    const result = await consumeSourceControlEvent(ctx, event);
    await ctx.store.updateProviderDeliveryStatus(deliveryId, {
      status: result.triggered ? "processed" : "skipped",
      processedAt: now(ctx),
      attemptCount: delivery.attemptCount + 1,
      lastError: result.triggered ? null : result.reason,
    });
  } catch (e) {
    await ctx.store.updateProviderDeliveryStatus(deliveryId, { status: "failed", processedAt: now(ctx), attemptCount: delivery.attemptCount + 1, lastError: e instanceof Error ? e.message : String(e) });
  }
}
