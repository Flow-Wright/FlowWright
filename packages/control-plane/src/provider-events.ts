/**
 * Consume a normalized source-control event and trigger a run.
 *
 * Core project/run services consume a
 * provider-neutral {@link SourceControlEvent} — importing no GitHub/GitLab SDK or
 * payload type — resolve the linked project, apply the fork-trust gate and the
 * project's trigger policy, and enqueue **at most one** run per accepted event.
 * Every skip records a non-sensitive reason for diagnostics.
 */
import type { ProjectRow, ProviderInstallationRow } from "@flowwright/runtime";
import type { ServiceContext } from "./services/index.js";
import { recordAudit } from "./services/index.js";
import { asTriggerPolicy, evaluateTriggerPolicy } from "./source-control/trigger-policy.js";
import { isTrustedEvent } from "./source-control/fork-trust.js";
import { resolveInstallationAuth } from "./source-control/installation-auth.js";
import type { SourceControlEvent } from "./source-control/provider-adapter.js";

const DEFAULT_PIPELINE_PATH = "pipeline.ts";

export type ConsumeEventResult =
  | { triggered: true; runId: string; projectId: string }
  | { triggered: false; reason: string };

/** Evaluate an event against the linked project's policy and, if accepted,
 * enqueue exactly one run. Never throws for a routine skip — returns a reason. */
export async function consumeSourceControlEvent(ctx: ServiceContext, event: SourceControlEvent): Promise<ConsumeEventResult> {
  // Run-level idempotency: one run per delivery, even across reconcile/crash.
  const existingRun = await ctx.store.getRunByDeliveryId(event.deliveryId);
  if (existingRun !== null) return { triggered: true, runId: existingRun.id, projectId: existingRun.projectId ?? "" };

  // One managed project per repo: every branch and PR routes to the single repo-level link.
  const link = await ctx.store.findLinkForRepository(event.installationId, event.repositoryId);
  if (link === null) return skip(ctx, event, "no project linked to this repository");

  const installation = await ctx.store.getProviderInstallation(event.installationId);
  if (installation === null) return skip(ctx, event, "installation not found");
  if (installation.state === "revoked" || installation.state === "suspended") return skip(ctx, event, `installation ${installation.state}`);

  const project = await ctx.store.getProject(link.projectId);
  if (project === null || project.archived) return skip(ctx, event, "project missing or archived");

  const workspace = await ctx.store.getWorkspace(project.workspaceId);
  if (workspace === null || workspace.archived) return skip(ctx, event, "workspace missing or archived");

  // Fork trust gate BEFORE any credentialed work (fork events are rejected).
  const trust = isTrustedEvent(event);
  if (!trust.trusted) return skip(ctx, event, trust.reason);

  // Trigger policy: the default (no policy) is no provider-triggered execution.
  const decision = evaluateTriggerPolicy(event, asTriggerPolicy(link.triggers));
  if (!decision.accepted) return skip(ctx, event, decision.reason);

  // Per-ref pipeline gate: the repo project spans all branches/PRs, so verify the pipeline
  // file actually exists at this event's ref before enqueuing — a branch without it must not
  // produce a noisy failed run. Fail-closed: a missing/unreachable provider skips (no run).
  const gate = await pipelinePresent(ctx, installation, event, link.pipelinePath);
  if (!gate.present) return skip(ctx, event, gate.reason);

  const runId = await enqueueRun(ctx, project, event, installation.configId);
  await recordAudit(
    { ...ctx, actor: `provider:${event.provider}` },
    "run.trigger",
    project.id,
    { runId, provider: event.provider, event: event.type, ref: event.ref, sha: event.sha, deliveryId: event.deliveryId },
    project.workspaceId,
  );
  return { triggered: true, runId, projectId: project.id };
}

/** Enqueue one run for a provider-triggered project, stamping the source context
 * (incl. the event SHA/head ref) so the worker checks out the immutable commit
 * and the run is idempotent per delivery. Prefers the platform queue;
 * falls back to a direct queued-run insert so the domain is exercisable without a pool. */
async function enqueueRun(ctx: ServiceContext, project: ProjectRow, event: SourceControlEvent, configId: string): Promise<string> {
  // ponytail: uses the webhook sender (pusher / PR actor), not the per-commit
  // author. Upgrade path: read head_commit.author from the raw push payload.
  const login = event.sender?.login;
  const triggeredBy = login ? `${event.provider}:${login}` : `provider:${event.provider}`;
  const source = {
    provider: event.provider,
    configId,
    repositoryId: event.repositoryId,
    eventType: event.type,
    ref: event.ref,
    sha: event.sha,
    ...(event.headRef !== undefined ? { headRef: event.headRef } : {}),
    ...(event.changeNumber !== undefined ? { changeNumber: event.changeNumber } : {}),
    deliveryId: event.deliveryId,
  };
  if (ctx.queue) {
    return ctx.queue.enqueue(project, triggeredBy, { priority: project.priority, source });
  }
  const runId = ctx.genId();
  await ctx.store.enqueueRun({
    id: runId,
    pipeline: project.name,
    projectId: project.id,
    queuedAt: (ctx.now ?? Date.now)(),
    triggeredBy,
    priority: project.priority,
    source,
    ...(project.requiredLabels.length > 0 || project.requiredCapabilities.length > 0 || project.preferredLabels.length > 0
      ? { routing: { requiredLabels: project.requiredLabels, requiredCapabilities: project.requiredCapabilities, preferredLabels: project.preferredLabels } }
      : {}),
  });
  return runId;
}

/** Does the pipeline file exist at this event's commit? Probes the provider at the
 * immutable event SHA. Fail-closed — a missing registry/adapter or a probe error means
 * "not present" (no run) rather than a bad build. */
async function pipelinePresent(
  ctx: ServiceContext,
  installation: ProviderInstallationRow,
  event: SourceControlEvent,
  pipelinePath: string | null,
): Promise<{ present: true } | { present: false; reason: string }> {
  const registry = ctx.providerRegistry;
  if (registry === undefined || !registry.has(installation.configId)) return { present: false, reason: "provider unavailable for pipeline check" };
  const adapter = registry.get(installation.configId);
  const path = pipelinePath ?? DEFAULT_PIPELINE_PATH;
  try {
    const auth = await resolveInstallationAuth(ctx, installation);
    const ok = await adapter.pathExistsAtRef(installation.providerInstallationId, installation.baseUrl, event.repositoryId, path, event.sha, auth);
    return ok ? { present: true } : { present: false, reason: `no ${path} at ${event.sha}` };
  } catch (e) {
    return { present: false, reason: `pipeline check failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function skip(ctx: ServiceContext, event: SourceControlEvent, reason: string): Promise<ConsumeEventResult> {
  await recordAudit({ ...ctx, actor: `provider:${event.provider}` }, "provider.event.skipped", event.repositoryId, { provider: event.provider, event: event.type, deliveryId: event.deliveryId, reason });
  return { triggered: false, reason };
}
