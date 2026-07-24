/**
 * Execution-coupled request handlers — run upload, project-run trigger, and
 * inbound webhooks — as framework-independent functions over `(req, res)`. The
 * Nest controllers delegate here, so IR validation, SSE framing,
 * queue-vs-inline execution, and raw-body HMAC verification live in exactly one
 * framework-independent place.
 *
 * Authorization is the caller's job; these functions assume the caller already
 * holds `run:trigger`. The webhook's signature *is* its authentication, so it
 * is verified here.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExecutionPlan } from "@flowwright/core";
import {
  LocalShellExecutor,
  createEventLogSubscriber,
  createHistorySubscriber,
  runPlan,
  type ProjectRow,
} from "@flowwright/runtime";
import { parseRunTriggerRequest, parseRunUploadRequest, type RunResultDto, type WebhookAcceptedDto } from "@flowwright/api-contract";
import { json } from "./dashboard.js";
import { recordAudit, validatePlan, type ServiceContext, type ServiceError } from "./services/index.js";
import { PolicyError, runProject } from "./projects.js";
import { isWebhookProvider, normalizeRepo, parseWebhook, verifyWebhook, type WebhookProvider } from "./webhooks.js";
import { silentLogger, type Logger } from "./logger.js";
import type { QueueEvent } from "./queue.js";

export interface IngestDeps {
  /** Execution context: store, logsRoot, env, cwd, executor, policy, secretKey,
   * genId, queue, and the caller's `actor` (used as the run's `triggeredBy`). */
  ctx: ServiceContext;
  logger?: Logger;
  /** Test seam: capture a triggered project instead of executing it. */
  onTrigger?: (project: ProjectRow) => void;
}

function sendServiceError(res: ServerResponse, e: ServiceError): void {
  const status = e.kind === "not_found" ? 404 : e.kind === "conflict" ? 409 : e.kind === "forbidden" ? 403 : 400;
  if (e.kind === "forbidden" && e.violations) json(res, status, { error: e.message, violations: e.violations });
  else if (e.kind === "invalid" && e.details !== undefined) json(res, status, { error: e.message, errors: e.details });
  else json(res, status, { error: e.message });
}

const wantsStream = (req: IncomingMessage): boolean => (req.headers.accept ?? "").includes("text/event-stream");
const openSse = (res: ServerResponse): ((obj: unknown) => void) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  // The emitter fires from run execution, which can outlive the client. A late write to an ended
  // socket emits ERR_STREAM_WRITE_AFTER_END — handle it (never crash) and skip writing when gone.
  res.on("error", () => {});
  return (obj: unknown): void => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
};

/** `POST /api/runs` — accept an uploaded IR, validate + policy-gate it, then
 * execute it (sync JSON or live SSE). Persists the IR so the run can be replayed.
 * `raw` is the already-read request body; the caller owns body-size limits. */
export async function ingestRunUpload(req: IncomingMessage, raw: string, res: ServerResponse, deps: IngestDeps): Promise<void> {
  const { ctx } = deps;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "invalid JSON" });
    return;
  }
  const envelope = parseRunUploadRequest(body);
  if (!envelope.ok) {
    json(res, 400, envelope.error);
    return;
  }
  const validated = validatePlan(ctx, envelope.value.plan);
  if (!validated.ok) {
    sendServiceError(res, validated.error);
    return;
  }
  const plan = validated.value as ExecutionPlan;

  const runId = ctx.genId();
  (deps.logger ?? silentLogger).info("run.accepted", { runId, stages: plan.stages.length });
  await ctx.store.saveRunPlan(runId, JSON.stringify(plan));

  const triggeredBy = ctx.actor ?? "anonymous";
  const history = createHistorySubscriber({ store: ctx.store, logsDir: ctx.logsRoot, genId: () => runId, triggeredBy });
  const eventLog = createEventLogSubscriber({ store: ctx.store, runId });
  const executor = ctx.executor ?? new LocalShellExecutor();
  const runOpts = { cwd: ctx.cwd ?? ".", env: ctx.env ?? {}, executor };

  if (wantsStream(req)) {
    const sse = openSse(res);
    sse({ type: "run.accepted", runId });
    const result = await runPlan(plan, { ...runOpts, emit: (e) => { history(e); eventLog(e); sse(e); } });
    sse({ type: "run.result", runId, status: result.status, exitCode: result.exitCode });
    res.end();
    return;
  }
  const result = await runPlan(plan, { ...runOpts, emit: (e) => { history(e); eventLog(e); } });
  json(res, 200, { runId, status: result.status, exitCode: result.exitCode } satisfies RunResultDto);
}

/** Run a stored project — enqueue when a queue is present, else execute inline;
 * either form can stream live (SSE) or return a sync result. */
export async function ingestProjectRun(req: IncomingMessage, res: ServerResponse, deps: IngestDeps, project: ProjectRow, body?: unknown): Promise<void> {
  const { ctx } = deps;
  const workspace = await ctx.store.getWorkspace(project.workspaceId);
  if (workspace === null || workspace.archived) {
    json(res, 403, { error: "workspace is archived" });
    return;
  }
  // Optional `{ branch }` — run against a chosen branch instead of the project default.
  const trigger = parseRunTriggerRequest(body);
  if (!trigger.ok) {
    json(res, 400, { error: trigger.error });
    return;
  }
  const branch = trigger.value.branch;
  const triggeredBy = ctx.actor ?? "anonymous";
  await recordAudit(ctx, "run.trigger", project.id, branch !== undefined ? { branch } : undefined, project.workspaceId);
  const log = deps.logger ?? silentLogger;

  if (ctx.queue) {
    const stream = wantsStream(req) && (await ctx.queue.stats()).concurrency > 0;
    const runId = await ctx.queue.enqueue(project, triggeredBy, branch !== undefined ? { gitBranch: branch } : undefined);
    log.info("run.queued", { runId, projectId: project.id, triggeredBy });
    if (!stream) {
      const runNumber = (await ctx.store.getRun(runId))?.runNumber ?? null;
      json(res, 202, { runId, runNumber, status: "queued" });
      return;
    }
    const sse = openSse(res);
    sse({ type: "phase", line: "queued" });
    const unsubscribe = ctx.queue.subscribe(runId, (event: QueueEvent) => {
      sse(event);
      if (event.type === "run.result" || event.type === "error") {
        unsubscribe();
        res.end();
      }
    });
    res.on("close", unsubscribe);
    return;
  }

  const base = {
    store: ctx.store,
    logsRoot: ctx.logsRoot,
    genId: ctx.genId,
    env: ctx.env ?? {},
    triggeredBy,
    ...(branch !== undefined ? { branch } : {}),
    ...(ctx.policy ? { policy: ctx.policy } : {}),
    ...(ctx.executor ? { executor: ctx.executor } : {}),
    ...(ctx.secretKey !== undefined ? { secretKey: ctx.secretKey } : {}),
    ...(ctx.gitProxyEnv !== undefined ? { gitProxyEnv: ctx.gitProxyEnv } : {}),
  };
  if (wantsStream(req)) {
    const sse = openSse(res);
    try {
      const result = await runProject(project, { ...base, log: (line) => sse({ type: "phase", line }), emit: (e) => sse(e) });
      sse({ type: "run.result", runId: result.runId, status: result.status, exitCode: result.exitCode });
    } catch (e) {
      if (e instanceof PolicyError) sse({ type: "error", error: "policy violation", violations: e.violations });
      else sse({ type: "error", error: e instanceof Error ? e.message : String(e) });
    }
    res.end();
    return;
  }
  try {
    const result: RunResultDto = await runProject(project, base);
    json(res, 200, result);
  } catch (e) {
    if (e instanceof PolicyError) json(res, 403, { error: "policy violation", violations: e.violations });
    else json(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
}

/** Fire-and-forget trigger used by webhooks/schedules: audit under `triggeredBy`,
 * then enqueue (queue), defer to `onTrigger` (test seam), or execute inline. */
export async function triggerProjectRun(deps: IngestDeps, project: ProjectRow, triggeredBy: string): Promise<void> {
  const { ctx } = deps;
  const log = deps.logger ?? silentLogger;
  const workspace = await ctx.store.getWorkspace(project.workspaceId);
  if (workspace === null || workspace.archived) {
    log.warn("run.trigger.skipped", { projectId: project.id, workspaceId: project.workspaceId, reason: "workspace archived" });
    return;
  }
  await recordAudit({ ...ctx, actor: triggeredBy }, "run.trigger", project.id, undefined, project.workspaceId);
  if (deps.onTrigger) {
    deps.onTrigger(project);
    log.info("run.triggered", { projectId: project.id, triggeredBy });
    return;
  }
  if (ctx.queue) {
    const runId = await ctx.queue.enqueue(project, triggeredBy);
    log.info("run.triggered", { runId, projectId: project.id, triggeredBy });
    return;
  }
  void runProject(project, {
    store: ctx.store,
    logsRoot: ctx.logsRoot,
    genId: ctx.genId,
    env: ctx.env ?? {},
    triggeredBy,
    ...(ctx.policy ? { policy: ctx.policy } : {}),
    ...(ctx.executor ? { executor: ctx.executor } : {}),
    ...(ctx.secretKey !== undefined ? { secretKey: ctx.secretKey } : {}),
    ...(ctx.gitProxyEnv !== undefined ? { gitProxyEnv: ctx.gitProxyEnv } : {}),
  }).catch(() => {});
}

/** `POST /api/webhooks/:provider` — verify the raw-body HMAC, then trigger every
 * matching project. The signature is the authentication. */
export async function ingestWebhook(req: IncomingMessage, raw: string, res: ServerResponse, deps: IngestDeps, provider: string, webhookSecret?: string): Promise<void> {
  if (webhookSecret === undefined) {
    json(res, 404, { error: "webhooks not configured" });
    return;
  }
  if (!isWebhookProvider(provider)) {
    json(res, 404, { error: `unknown webhook provider: ${provider}` });
    return;
  }
  if (!verifyWebhook(provider as WebhookProvider, req.headers, raw, webhookSecret)) {
    json(res, 401, { error: "invalid signature" });
    return;
  }
  const event = parseWebhook(provider as WebhookProvider, req.headers, raw);
  if (event === null) {
    json(res, 400, { error: "invalid payload" });
    return;
  }
  if (!event.isPush) {
    json(res, 202, { ignored: `event "${event.event}" is not a push` });
    return;
  }
  if (event.repo === null) {
    json(res, 202, { ignored: "no repository in payload" });
    return;
  }
  const target = normalizeRepo(event.repo);
  const matched = (await deps.ctx.store.listProjects())
    .filter((p) => !p.archived && normalizeRepo(p.repo) === target && (p.branch === null || p.branch === event.branch));
  for (const project of matched) await triggerProjectRun(deps, project, `webhook:${provider}`);
  json(res, 202, { triggered: matched.map((p) => p.id), branch: event.branch } satisfies WebhookAcceptedDto);
}
