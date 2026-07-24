/**
 * SQLite run-history store. Metadata only (runs + stages); logs live on disk.
 *
 * Uses the built-in `node:sqlite` in WAL mode with a busy timeout so concurrent
 * runs don't corrupt state. `node:sqlite` is flag-gated before Node 24, so this
 * is a **lazy async factory**: importing the runtime never loads it, and callers
 * get a clear error if it isn't available.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { runMigrations } from "./migrations.js";
import {
  jsonOrNull,
  num,
  numOrNull,
  rowToAnnouncement,
  strArray,
  strOrNull,
  toArtifact,
  toAudit,
  toChallenge,
  toCommit,
  toCredential,
  toExternalIdentity,
  toMfaMethod,
  toNotification,
  toNotificationChannel,
  toNotificationDelivery,
  toNotificationEvent,
  toNotificationPreference,
  toNotificationSubscription,
  toProject,
  toProjectRepositoryLink,
  toProviderDelivery,
  toProviderInstallation,
  toProviderRepository,
  toRun,
  toSession,
  toSourceControlProviderConfig,
  toStage,
  toStoredEvent,
  toUser,
  toWorker,
  toWorkerIdentity,
  toWorkspace,
  toWorkspaceMember,
} from "./store-shared/rows.js";
import { SQL } from "./store-shared/sql.js";

// Load via require (not dynamic import) so bundler/test loaders don't intercept
// this flag-gated builtin; node resolves it natively when the flag is present.
const nodeRequire = createRequire(import.meta.url);

/**
 * How many of the oldest queued runs a single claim scans for a compatible match
 *. Bounds per-claim cost; a compatible run beyond this window waits until
 * the head drains. Raise (or add a partial queued-runs index) if queues get deep.
 */
const CLAIM_SCAN_WINDOW = 200;
/** A worker counts as live alternative capacity (preservation) only if it
 * heartbeat within this window. Mirrors the read model's WORKER_STALE_MS. */
const WORKER_FRESH_MS = 15_000;
/** Server-owned scheduling config, stamped into `meta` from server config:
 * which labels/capabilities are "specialized" (preserve their workers) and the
 * per-label concurrent-run pool quotas. Absent keys → the feature is off. */
export const META_SPECIALIZED = "scheduling_specialized";
export const META_POOL_QUOTAS = "scheduling_pool_quotas";

export interface RunRow {
  id: string;
  pipeline: string;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  exitCode: number | null;
  gitBranch: string | null;
  gitSha: string | null;
  projectId: string | null;
  /** Per-project sequential number (`#N`, restarts at 1 per project). Null for
   * local/uploaded runs that have no project. */
  runNumber: number | null;
  /** Owning workspace; snapshot from the project at enqueue. Null for
   * local/uploaded runs that have no project. */
  workspaceId: string | null;
  /** Who/what started this run: a user name, `webhook:github`, `schedule`, etc. */
  triggeredBy: string | null;
  /** The worker that claimed/ran it (retained after completion for display). */
  workerId: string | null;
  /** Worker labels this run requires. Snapshot from the project at enqueue; `[]` = any worker. */
  requiredLabels: string[];
  /** Worker capabilities this run requires. Snapshot at enqueue; `[]` = none. */
  requiredCapabilities: string[];
  /** Scheduling priority; higher is claimed first. Snapshot at enqueue
   * (project default unless the trigger overrides). Default 0. */
  priority: number;
  /** Soft-affinity worker labels: a worker that has these is preferred for
   * this run, but they never gate compatibility. Snapshot at enqueue; `[]` = none. */
  preferredLabels: string[];
  /** Source-control context  when this run was triggered by a
   * provider event; null for manual/scheduled/local runs. `sha`/`headRef` reuse
   * {@link RunRow.gitSha}/{@link RunRow.gitBranch}; `deliveryId` is the one-run-per-
   * delivery idempotency key. */
  source: RunSourceContext | null;
  /** Last provider status state reported for this run: a coarse
   * `NormalizedRunStatus` (`running`/`succeeded`/`failed`/`cancelled`); null =
   * nothing reported yet. Drives idempotent, convergent status reporting. */
  statusReported: string | null;
  /** Provider check-run id for a run reported via the GitHub Checks API (vs. a plain
   * commit status). Persisted so later state changes update the same check run; null =
   * no check run created (or the provider reports commit statuses). */
  checkRunId: string | null;
  /** Run kind: `null`/`"run"` = a normal run; `"validation"` = a dry-run that stops
   * after the recording pass (clone→setup→load→validate→policy→routing) and never
   * executes stages. Stamped at enqueue; survives the claim so the worker knows to
   * short-circuit. */
  kind: string | null;
}

/** Immutable source context stamped on a provider-triggered run. */
export interface RunSourceContext {
  provider: string;
  /** App config that triggered this run (multiple app configurations); defaults to provider. */
  configId: string;
  repositoryId: string;
  eventType: string;
  ref: string;
  changeNumber: number | null;
  deliveryId: string;
}

/** Aggregate run statistics over a time window (dashboard metrics summary). */
/** Optional predicates for the workspace-scoped Runs index. Each is
 * ANDed; omitted fields don't constrain. `from`/`to` bound `startedAt` (ms). */
export interface RunFilters {
  projectId?: string;
  status?: string;
  branch?: string;
  changeNumber?: number;
  trigger?: string;
  from?: number;
  to?: number;
}

/** One ref (branch or PR) a project's runs have targeted, with its latest run. */
export interface ProjectRefRow {
  ref: string;
  kind: "branch" | "pull_request";
  branch: string | null;
  changeNumber: number | null;
  total: number;
  lastRunId: string;
  lastStatus: string;
  lastFinishedAt: number | null;
  lastStartedAt: number;
}

export interface RunStatsRow {
  /** Runs started in the window. */
  total: number;
  success: number;
  failed: number;
  /** Mean duration (ms) of decided (success/failed) runs, or null if none. */
  avgDurationMs: number | null;
  /** 95th-percentile duration (ms) of decided runs, or null if none. */
  p95DurationMs: number | null;
}

/** One UTC-day bucket of run counts (dashboard throughput chart). */
export interface RunDayRow {
  /** Epoch ms of the UTC day start. */
  dayStartMs: number;
  total: number;
  success: number;
  failed: number;
}

/** A workspace: the owner/grouping entity above projects —
 * a person, team, company, tenant, or provider org. */
export interface WorkspaceRow {
  id: string;
  /** URL-safe unique handle (e.g. `default`, `platform`). */
  slug: string;
  name: string;
  createdAt: number;
  /** Archived workspaces are hidden by default. */
  archived: boolean;
  /** Cap on simultaneously-running runs across the workspace; null = unlimited. */
  maxConcurrency: number | null;
  /** Retention window in days for this workspace's runs; null = inherit instance default. */
  retentionDays: number | null;
  /** Worker labels a project in this workspace may require (routing ceiling);
   * null = unrestricted. A project's required labels must be a subset of this. */
  allowedLabels: string[] | null;
  /** Artifact storage quota in bytes; null = unlimited. Over it, new runs
   * stop collecting artifacts. */
  artifactQuotaBytes: number | null;
}

/** Membership of a user in a workspace, with a workspace-scoped role. */
export interface WorkspaceMemberRow {
  workspaceId: string;
  userId: string;
  /** `workspace_admin` > `workspace_member` > `workspace_viewer`. */
  role: string;
  createdAt: number;
  /** True when owned by org-member sync: removed when the member leaves the org.
   * Manual grants (false) are never auto-pruned. */
  managed: boolean;
}

/** A provider user identity proven by the OAuth account-link flow. Member sync maps
 * an org member to a local user by matching `providerUserId` here (never by email,
 * never auto-creating users). */
export interface UserExternalIdentityRow {
  /** The source-control app config the identity was proven against. */
  configId: string;
  provider: string;
  providerUserId: string;
  userId: string;
  login: string;
  verifiedAt: number;
}

export interface ProjectRow {
  id: string;
  /** Owning workspace. Every project belongs to exactly one. */
  workspaceId: string;
  /** Human-readable URL slug, unique within the workspace. */
  slug: string;
  name: string;
  /** Git URL (or local path) to check out. */
  repo: string;
  branch: string | null;
  /** Pipeline file within the repo. Default `"pipeline.ts"`. */
  file: string;
  /** Setup/install command to run after checkout. Default: detected install. */
  setup: string | null;
  /** Cron schedule (5-field) for periodic runs, or null. */
  schedule: string | null;
  /** Archived projects are hidden by default and never auto-triggered. */
  archived: boolean;
  createdAt: number;
  /** Worker labels a run of this project requires; `[]` = any worker. */
  requiredLabels: string[];
  /** Worker capabilities a run of this project requires; `[]` = none. */
  requiredCapabilities: string[];
  /** Default scheduling priority for this project's runs. Default 0. */
  priority: number;
  /** Max simultaneously-running runs for this project; null = unlimited. */
  maxConcurrency: number | null;
  /** Soft-affinity worker labels for this project's runs; `[]` = none. */
  preferredLabels: string[];
}

export interface UserRow {
  id: string;
  name: string;
  /** Coarse role: admin (manage) > member (run) > viewer (read). */
  role: string;
  createdAt: number;
  passwordHash: string | null;
  forcePasswordChange: boolean;
  /** `human` (logs in with a password) or `service` (password-less, token-only automation identity). */
  kind: "human" | "service";
  /** Optional login email (unique, case-insensitive); humans may sign in with it or their name. */
  email: string | null;
  locale: "en" | "es" | null;
  /** Non-null confines a `service` account to that one workspace (its effective
   * permissions collapse to `workspace:read`); null = a global account. */
  workspaceScope: string | null;
  /** When the login email was verified for notification delivery.
   * Nulled automatically whenever the email changes. */
  emailVerifiedAt: number | null;
  /** IANA timezone for digest scheduling. Null → UTC. */
  timezone: string | null;
  /** Local hour (0-23) the daily email digest closes. Null → 8. */
  digestHour: number | null;
}

export interface SessionRow {
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  /** Session assurance (MFA). How the session most recently authenticated. */
  authMethod?: "password" | "password_totp" | "password_recovery";
  /** When the session last completed authentication (epoch ms). Defaults to createdAt. */
  authenticatedAt?: number;
  /** When MFA was last verified for this session (epoch ms), or null. Drives step-up. */
  mfaVerifiedAt?: number | null;
  /** True while a policy-covered user must enroll before using ordinary routes. */
  mfaEnrollmentRequired?: boolean;
}

/** One enrolled second factor. Method-neutral; TOTP is the only v1 kind. */
export interface MfaMethodRow {
  id: string;
  userId: string;
  kind: "totp";
  state: "pending" | "active";
  /** The TOTP secret, encrypted through the server envelope — never plaintext at rest. */
  secretEnc: string;
  createdAt: number;
  verifiedAt: number | null;
  /** When an unverified (pending) method expires and is ignored/reaped. */
  pendingExpiresAt: number | null;
  /** Highest accepted TOTP time-step; reuse of this or earlier is rejected. */
  lastUsedCounter: number | null;
}

/** A short-lived post-password login challenge. Opaque, single-consume. */
export interface AuthChallengeRow {
  id: string;
  userId: string;
  tokenHash: string;
  kind: "login_mfa" | "email_verify";
  createdAt: number;
  expiresAt: number;
  failedAttempts: number;
}

/** An append-only audit record: who did what to which resource, and when. */
export interface AuditRow {
  seq: number;
  at: number;
  /** The principal that performed the action (user name, `schedule`, etc.). */
  actor: string;
  /** Machine-stable action, e.g. `project.update`, `secret.set`, `run.cancel`. */
  action: string;
  /** The affected resource id (a project id, run id, worker id, …). */
  target: string;
  /** Owning workspace when the affected resource is workspace-owned. */
  workspaceId: string | null;
  /** Non-sensitive context (never a secret value). */
  details: unknown;
}

/** A project's editable configuration — the shape {@link ProjectRepository.updateProject}
 * accepts, and the payload snapshotted into revision history (`id`/`workspaceId`/
 * `createdAt`/`archived` are excluded: identity + archive toggles aren't config). */
export interface ProjectConfig {
  name: string;
  repo: string;
  branch: string | null;
  file: string;
  setup: string | null;
  schedule: string | null;
  requiredLabels: string[];
  requiredCapabilities: string[];
  priority: number;
  maxConcurrency: number | null;
  preferredLabels: string[];
}

/** One immutable snapshot of a project's config, recorded on every create/update. */
export interface ProjectConfigVersionRow {
  /** Autoincrement id; doubles as the version cursor (higher = newer). */
  seq: number;
  projectId: string;
  workspaceId: string | null;
  at: number;
  /** The principal that made the change. */
  actor: string;
  config: ProjectConfig;
}

/** A durable notification-outbox event. Deduped by `dedupeKey`. */
export interface NotificationEventRow {
  id: string;
  workspaceId: string | null;
  projectId: string | null;
  eventType: string;
  category: string;
  severity: string;
  kind: string;
  sourceType: string;
  sourceId: string;
  actorId: string | null;
  occurredAt: number;
  dedupeKey: string;
  payload: Record<string, unknown>;
  processedAt: number | null;
  processingAttempts: number;
  lastError: string | null;
}

/** One user's inbox item for one event (unique per event+user). */
export interface NotificationRow {
  id: string;
  eventId: string;
  userId: string;
  workspaceId: string | null;
  projectId: string | null;
  titleKey: string;
  bodyKey: string;
  renderData: Record<string, unknown>;
  severity: string;
  kind: string;
  actionType: string | null;
  actionTarget: string | null;
  createdAt: number;
  readAt: number | null;
  resolvedAt: number | null;
  archivedAt: number | null;
  expiresAt: number | null;
}

/**
 * A per-user (or, with userId `'*'`, per-workspace default) delivery rule.
 * `workspaceId`/`eventType` use `''` for "any" (they're part of the PK).
 */
export interface NotificationPreferenceRow {
  userId: string;
  workspaceId: string;
  category: string;
  eventType: string;
  inAppMode: string;
  emailMode: string;
  updatedAt: number;
}

/** One outbound message for one notification+channel — the durable delivery
 * queue row: lease-claimed, retried with backoff, idempotent per
 * `idempotencyKey`. */
export interface NotificationDeliveryRow {
  id: string;
  notificationId: string;
  channel: string;
  destinationRef: string | null;
  state: "pending" | "claimed" | "delivered" | "retry_wait" | "permanently_failed" | "suppressed" | "cancelled";
  idempotencyKey: string;
  scheduledAt: number;
  claimedAt: number | null;
  claimedBy: string | null;
  leaseExpiresAt: number | null;
  attemptCount: number;
  lastAttemptAt: number | null;
  deliveredAt: number | null;
  providerMessageId: string | null;
  lastErrorCode: string | null;
  lastError: string | null;
}

/** A workspace-scoped outbound notification channel: a webhook
 * destination with a payload format. The URL is encrypted at rest. */
export interface NotificationChannelRow {
  id: string;
  workspaceId: string;
  name: string;
  format: "generic" | "slack" | "teams";
  urlEnc: string;
  /** Event-type allowlist; empty = every workspace event. */
  events: string[];
  enabled: boolean;
  createdAt: number;
  lastDeliveryAt: number | null;
  lastError: string | null;
}

/** An explicit project/run watch. */
export interface NotificationSubscriptionRow {
  id: string;
  userId: string;
  workspaceId: string;
  resourceType: string;
  resourceId: string;
  eventFilter: string[];
  createdAt: number;
}

export interface WorkerRow {
  id: string;
  host: string;
  pid: number;
  /** Max concurrent runs this worker executes. */
  concurrency: number;
  labels: string[];
  /** Abilities the worker provides, e.g. `docker`, `linux`, `arm64`. */
  capabilities: string[];
  version: string;
  /** Worker↔server protocol version this worker speaks; 0 for legacy rows. */
  protocol: number;
  startedAt: number;
  lastSeen: number;
  /** Runs currently executing on this worker (from its last heartbeat). */
  active: number;
  /** When true, the worker stops claiming new runs (finishes in-flight ones). */
  draining: boolean;
  /** The server-owned identity  this worker authenticated as, or null if it
   * presented no/invalid enrollment token (an untrusted worker). */
  identity: string | null;
  /** True iff the worker authenticated against a known, non-revoked identity. */
  trusted: boolean;
  /** Server-assigned labels stamped at registration. Empty when untrusted.
   * Privileged gates (production routing, credential access) match these only;
   * the self-asserted {@link WorkerRow.labels} are untrusted routing hints. */
  trustedLabels: string[];
  /** Outbound-proxy mode this worker booted with; null for legacy rows. */
  proxyMode: "inherit" | "disabled" | "custom" | null;
  /** The proxy revision an inheriting worker is running; null for disabled/custom/legacy. */
  proxyRevision: number | null;
}

/** A durable, server-owned worker identity: an enrollment token (hashed at
 * rest) plus the trusted labels the server grants to whoever holds the token. */
export interface WorkerIdentityRow {
  name: string;
  /** Labels the server vouches for; stamped onto a worker that presents the token. */
  trustedLabels: string[];
  /** When true, the token no longer authenticates (kept for audit, fail closed). */
  revoked: boolean;
  createdAt: number;
  /** Last successful authentication (registration), or null if never used. */
  lastSeenAt: number | null;
}

/**
 * A first-class credential. The encrypted value is opaque to the store
 * (`valueEnc`); the store never decrypts. `scopeRef` is the project id for
 * project scope, `null` for instance scope.
 */
export interface CredentialRow {
  id: string;
  name: string;
  type: string;
  scopeKind: string;
  scopeRef: string | null;
  provider: string;
  valueEnc: string | null;
  providerRef: string | null;
  allowedWorkerLabels: string[] | null;
  createdAt: number;
  updatedAt: number;
  lastRotatedAt: number | null;
  lastUsedAt: number | null;
}

/**
 * A durably-stored execution event. `(runId, sequence)` is unique and monotonic
 * per run, so a consumer can reconnect with a cursor and replay missed events
 * before resuming live — including for runs executed by a remote worker.
 */
export interface StoredRunEvent {
  runId: string;
  sequence: number;
  type: string;
  emittedAt: number;
  workerId: string | null;
  payload: unknown;
}

export interface StageRow {
  runId: string;
  stageId: string;
  name: string;
  status: string;
  durationMs: number;
  attempts: number;
  orderIndex: number;
  /** Absolute start/finish (ms) for timeline rendering. */
  startedAt: number;
  finishedAt: number;
}

/** A collected run output. `name` is the path relative to the workspace;
 * the bytes live at `<logsRoot>/<runId>/artifacts/<name>`. */
export interface ArtifactRow {
  runId: string;
  stageId: string;
  name: string;
  sizeBytes: number;
  sha256: string;
  createdAt: number;
}

/** A run as the retention GC sees it: lifecycle + its total artifact bytes. */
export interface GcRunInfo {
  id: string;
  projectId: string | null;
  /** Owning workspace, for per-workspace retention. */
  workspaceId: string | null;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  artifactBytes: number;
}

/**
 * Persistence is split into focused, per-domain repository interfaces (CP-0005)
 * so a consumer can depend on just the surface it uses — e.g. a service that
 * manages projects takes a {@link ProjectRepository}, not the whole store — and
 * an alternate backend (e.g. Postgres) can implement a domain at a time. The
 * aggregate {@link RunStore} composes all of them and owns the connection
 * (`close`); the SQLite implementation ({@link openRunStore}) returns one object
 * that satisfies every repository.
 */

/** Runs, stages, the platform queue, leases, cancellation and replay plans.
 *
 * every method is async (returns a Promise) so one interface serves
 * both the synchronous `node:sqlite` store (which resolves immediately) and an
 * asynchronous PostgreSQL store (`pg`). */
export interface RunRepository {
  startRun(r: { id: string; pipeline: string; startedAt: number; gitBranch?: string; gitSha?: string; projectId?: string; triggeredBy?: string }): Promise<void>;
  /** Record a run as `queued` before a worker picks it up (platform queue).
   * `source`  stamps provider event context (incl. the event SHA/head ref)
   * so the worker can check out the immutable commit and the run is idempotent per delivery. */
  enqueueRun(r: { id: string; pipeline: string; projectId: string; queuedAt: number; triggeredBy?: string; priority?: number; kind?: string; gitBranch?: string; routing?: { requiredLabels?: string[]; requiredCapabilities?: string[]; preferredLabels?: string[] }; source?: { provider: string; configId?: string; repositoryId: string; eventType: string; ref: string; sha?: string; headRef?: string; changeNumber?: number; deliveryId: string } }): Promise<void>;
  /** The run created for a provider delivery (run-level idempotency), or null. */
  getRunByDeliveryId(deliveryId: string): Promise<RunRow | null>;
  /** Record the provider status state last reported for a run. */
  setRunStatusReported(runId: string, state: string): Promise<void>;
  /** Persist the provider check-run id + reported state together (Checks API path). */
  setRunCheckReported(runId: string, checkRunId: string, state: string): Promise<void>;
  /** Provider-triggered runs whose status may need (re)reporting: started
   * after `since`, and not yet reported or still `running`. Oldest first. */
  listRunsNeedingStatusReport(opts: { since: number; limit?: number }): Promise<RunRow[]>;
  /** Reset a run back to `queued` (e.g. boot recovery of an interrupted run). */
  requeueRun(id: string): Promise<void>;
  /** Project runs not yet finished (`queued`/`running`), oldest first. */
  pendingRuns(): Promise<Array<{ id: string; projectId: string }>>;
  /**
   * Atomically claim the oldest `queued` project run **compatible with this
   * worker**: the worker's `labels`/`capabilities` must contain every
   * `requiredLabel`  and `requiredCapability`  of the run. Flip it to
   * `running`, stamp `worker_id` + `leased_until`, return it; null if no
   * compatible run is queued. Skips incompatible older runs (no head-of-line
   * blocking). Safe across processes (BEGIN IMMEDIATE write lock).
   */
  claimNextRun(opts: { workerId: string; labels: string[]; capabilities: string[]; leaseMs: number; now: number }): Promise<RunRow | null>;
  /** Extend a running run's lease while a worker is still alive. */
  heartbeatRun(id: string, workerId: string, leasedUntil: number): Promise<void>;
  /** Requeue claimable runs whose lease expired (crashed worker). Returns count. */
  reapExpiredRuns(now: number): Promise<number>;
  /** Number of runs currently `queued`. */
  countQueued(): Promise<number>;
  /** Queued runs (oldest first) with their routing requirements (capacity read model). */
  listQueuedRunsWithRouting(): Promise<RunRow[]>;
  /** 1-based FIFO position of a `queued` run (1 = next to run). */
  queuePosition(id: string): Promise<number>;
  /**
   * Request cancellation. A `queued` run is cancelled immediately (no worker has
   * it); a `running` run is flagged so its owning worker can abort and finish it.
   * Atomic vs {@link claimNextRun}. Returns null if the run is unknown.
   */
  requestCancel(id: string, now: number): Promise<{ outcome: "cancelled" | "cancelling" | "already-terminal"; status: string } | null>;
  /** Has cancellation been requested for this run? (Polled by the executing worker.) */
  isCancelRequested(id: string): Promise<boolean>;
  // Uploaded-plan persistence (so an uploaded run can be replayed exactly).
  /** Persist the execution-plan IR (serialized) that a run executed. */
  saveRunPlan(runId: string, plan: string): Promise<void>;
  /** The serialized plan a run executed, or null (e.g. a project run). */
  getRunPlan(runId: string): Promise<string | null>;
  finishRun(id: string, p: { status: string; exitCode: number; finishedAt: number; durationMs: number }): Promise<void>;
  addStage(s: StageRow): Promise<void>;
  listRuns(limit?: number): Promise<RunRow[]>;
  listRunsForWorkspaces(workspaceIds: string[], limit?: number): Promise<RunRow[]>;
  /** Runs owned by one workspace, newest first, with optional filters
   * and offset pagination — backs the workspace-scoped Runs index. */
  listRunsByWorkspace(workspaceId: string, filters?: RunFilters, opts?: { limit?: number; offset?: number }): Promise<RunRow[]>;
  getRun(id: string): Promise<RunRow | null>;
  /** Resolve a run by its per-project sequential number. */
  getRunByProjectNumber(projectId: string, runNumber: number): Promise<RunRow | null>;
  getStages(runId: string): Promise<StageRow[]>;
  latestRunId(): Promise<string | null>;
  listProjectRuns(projectId: string, limit?: number): Promise<RunRow[]>;
  /** The distinct refs (branches + PRs) a project's runs have targeted, each with its
   * latest run, newest activity first (project Branches overview). */
  listProjectRefs(projectId: string): Promise<ProjectRefRow[]>;
  /** Runs claimed/executed by a worker (retained after completion), newest first. */
  listRunsByWorker(workerId: string, limit?: number): Promise<RunRow[]>;
  /** Find runs whose id, pipeline, or git branch contains `q` (case-insensitive), newest first. */
  searchRuns(q: string, limit?: number): Promise<RunRow[]>;
  searchRunsForWorkspaces(q: string, workspaceIds: string[], limit?: number): Promise<RunRow[]>;
  /** Aggregate run stats over runs started at/after `sinceMs` (dashboard metrics). */
  summarizeRuns(sinceMs: number): Promise<RunStatsRow>;
  summarizeRunsForWorkspaces(sinceMs: number, workspaceIds: string[]): Promise<RunStatsRow>;
  /** Per-UTC-day run counts for runs started at/after `sinceMs`, oldest first (not zero-filled). */
  summarizeRunsDaily(sinceMs: number): Promise<RunDayRow[]>;
  summarizeRunsDailyForWorkspaces(sinceMs: number, workspaceIds: string[]): Promise<RunDayRow[]>;
  // Retention GC: enumerate runs with their artifact byte totals, and prune
  // a run's rows across every related table.
  gcInventory(): Promise<GcRunInfo[]>;
  /** Delete a run and all its rows (stages, events, plan, artifacts). */
  pruneRun(id: string): Promise<void>;
}

/** Durable ordered event log (cross-process live streaming + reconnect). */
export interface EventRepository {
  /** Append one execution event, assigning the next monotonic per-run sequence. */
  appendRunEvent(e: { runId: string; type: string; emittedAt: number; workerId?: string; payload: unknown }): Promise<void>;
  /** Events for a run with `sequence > after`, ordered ascending. */
  getRunEvents(runId: string, after?: number, limit?: number): Promise<StoredRunEvent[]>;
  /** Highest stored sequence for a run (0 if none). */
  lastEventSequence(runId: string): Promise<number>;
}

/** Project configuration (platform mode). */
export interface ProjectRepository {
  addProject(p: ProjectRow): Promise<void>;
  /** Update a project's editable fields. Returns false if it doesn't exist. */
  updateProject(id: string, p: ProjectConfig): Promise<boolean>;
  /** Record an immutable snapshot of a project's config (revision history). */
  addProjectConfigVersion(v: { projectId: string; workspaceId: string | null; at: number; actor: string; config: ProjectConfig }): Promise<void>;
  /** A project's config revisions, newest first (backward-paged by `seq`). */
  listProjectConfigVersions(projectId: string, opts?: { limit?: number; before?: number }): Promise<ProjectConfigVersionRow[]>;
  /** One config revision by its `seq`, or null. */
  getProjectConfigVersion(seq: number): Promise<ProjectConfigVersionRow | null>;

  // --- notifications ---
  /** Insert an outbox event; a duplicate `dedupeKey` is silently ignored. Returns false on duplicate. */
  insertNotificationEvent(e: NotificationEventRow): Promise<boolean>;
  /** Unprocessed outbox events, oldest first, capped at `limit`; skips events with 5+ failed attempts. */
  listUnprocessedNotificationEvents(limit: number): Promise<NotificationEventRow[]>;
  /** Mark an event processed (or record a failed attempt when `error` is given). */
  markNotificationEventProcessed(id: string, p: { at: number; error?: string }): Promise<void>;
  /** Bulk-insert inbox rows; duplicates per (eventId, userId) are ignored. */
  insertNotifications(rows: NotificationRow[]): Promise<void>;
  /** A user's inbox, newest first; cursor is `createdAt,id` of the last row seen. */
  listNotifications(
    userId: string,
    opts?: { limit?: number; cursor?: { createdAt: number; id: string }; unreadOnly?: boolean; category?: string; workspaceId?: string; includeArchived?: boolean },
  ): Promise<NotificationRow[]>;
  countUnreadNotifications(userId: string): Promise<number>;
  /** One notification by id (any user — used by the delivery worker). */
  getNotification(id: string): Promise<NotificationRow | null>;
  /** Patch read/resolved/archived timestamps on the user's own notification. Returns false if not theirs. */
  updateNotification(userId: string, id: string, patch: { readAt?: number | null; resolvedAt?: number | null; archivedAt?: number | null }): Promise<boolean>;
  /** Mark all (or the given ids of) the user's notifications read. Returns the number updated. */
  markNotificationsRead(userId: string, at: number, ids?: string[]): Promise<number>;
  /** Preference rows for a user (pass `'*'` for workspace defaults). */
  listNotificationPreferences(userId: string, workspaceId?: string): Promise<NotificationPreferenceRow[]>;
  /** Replace all preference rows for a user (scoped to `workspaceId` when given). */
  replaceNotificationPreferences(userId: string, workspaceId: string | undefined, rows: NotificationPreferenceRow[]): Promise<void>;
  insertNotificationSubscription(s: NotificationSubscriptionRow): Promise<boolean>;
  listNotificationSubscriptions(opts: { userId?: string; resourceType?: string; resourceId?: string }): Promise<NotificationSubscriptionRow[]>;
  /** Delete a user's own subscription. Returns false if not theirs. */
  deleteNotificationSubscription(userId: string, id: string): Promise<boolean>;
  /** Prune expired/old-archived notifications and processed outbox events. */
  pruneNotifications(now: number, retentionMs: number): Promise<void>;
  /** Enqueue delivery rows; duplicates per `idempotencyKey` are ignored. Returns rows inserted. */
  insertNotificationDeliveries(rows: NotificationDeliveryRow[]): Promise<number>;
  /** Atomically claim due deliveries (pending/retry_wait, or an expired lease) with a lease. */
  claimDueNotificationDeliveries(claimedBy: string, now: number, leaseMs: number, limit: number): Promise<NotificationDeliveryRow[]>;
  /** Mark a delivery delivered. */
  completeNotificationDelivery(id: string, p: { at: number; providerMessageId?: string }): Promise<void>;
  /** Record a failed attempt: with `retryAt` → retry_wait, without → permanently_failed. */
  failNotificationDelivery(id: string, p: { at: number; errorCode: string; error: string; retryAt?: number }): Promise<void>;
  /** Delivery counts by state (for metrics). */
  countNotificationDeliveriesByState(): Promise<Record<string, number>>;
  /** Set (or clear) when the user's login email was verified for delivery. */
  setUserEmailVerifiedAt(id: string, at: number | null): Promise<boolean>;
  /** Set the user's digest timezone (IANA) and local hour. */
  setUserDigestSettings(id: string, timezone: string | null, digestHour: number | null): Promise<boolean>;
  /** Add notifications to a user's digest window; duplicates ignored. */
  insertNotificationDigestItems(items: Array<{ digestKey: string; notificationId: string; addedAt: number }>): Promise<void>;
  /** Digest keys whose window has closed and that have no delivery row yet. */
  listDueDigestKeys(now: number, limit: number): Promise<string[]>;
  listNotificationDigestItems(digestKey: string): Promise<Array<{ notificationId: string; addedAt: number }>>;
  deleteNotificationDigestItems(digestKey: string): Promise<number>;
  /** Digest groups whose window has closed but are not yet delivered (metrics). */
  countPendingDigestGroups(now: number): Promise<number>;
  /** Outbox lag (metrics): unprocessed events and the oldest occurrence. */
  countUnprocessedNotificationEvents(): Promise<{ count: number; oldestOccurredAt: number | null }>;
  /** Admin inspection: deliveries, newest first, optionally by state. */
  listNotificationDeliveriesAdmin(filter: { state?: string; limit: number }): Promise<NotificationDeliveryRow[]>;
  /** Admin retry: put a failed/waiting delivery back to pending now. */
  resetNotificationDelivery(id: string, at: number): Promise<boolean>;
  /** One outbox event by id (webhook deliveries render from the event). */
  getNotificationEvent(id: string): Promise<NotificationEventRow | null>;
  listNotificationChannels(workspaceId: string): Promise<NotificationChannelRow[]>;
  /** All enabled channels, instance-wide (the dispatcher's per-pass cache). */
  listEnabledNotificationChannels(): Promise<NotificationChannelRow[]>;
  getNotificationChannel(id: string): Promise<NotificationChannelRow | null>;
  insertNotificationChannel(row: NotificationChannelRow): Promise<void>;
  updateNotificationChannel(id: string, patch: { name?: string; format?: string; urlEnc?: string; events?: string[]; enabled?: boolean }): Promise<boolean>;
  deleteNotificationChannel(id: string): Promise<boolean>;
  /** Health bookkeeping: stamp the last delivery outcome. */
  recordNotificationChannelOutcome(id: string, o: { at: number; error: string | null }): Promise<void>;
  /** Archive/unarchive a project. Returns false if it doesn't exist. */
  setProjectArchived(id: string, archived: boolean): Promise<boolean>;
  /** Delete a project and its secrets. Returns false if it doesn't exist. */
  deleteProject(id: string): Promise<boolean>;
  listProjects(): Promise<ProjectRow[]>;
  listWorkspaceProjects(workspaceId: string, opts?: { query?: string; archived?: boolean; limit?: number; offset?: number }): Promise<ProjectRow[]>;
  getProject(id: string): Promise<ProjectRow | null>;
  /** Resolve a project by its workspace-unique slug. */
  getProjectBySlug(workspaceId: string, slug: string): Promise<ProjectRow | null>;
}

/** Workspaces and their membership — the owner/grouping entity
 * above projects, the unit of delegated administration and (later) scoped
 * credentials, routing, quotas, and audit. */
export interface WorkspaceRepository {
  addWorkspace(w: { id: string; slug: string; name: string; createdAt: number }): Promise<void>;
  /** Update a workspace's display name + operational settings. Returns false if absent. */
  updateWorkspace(id: string, p: { name: string; maxConcurrency: number | null; retentionDays: number | null; allowedLabels: string[] | null; artifactQuotaBytes: number | null }): Promise<boolean>;
  setWorkspaceArchived(id: string, archived: boolean): Promise<boolean>;
  listWorkspaces(): Promise<WorkspaceRow[]>;
  getWorkspace(id: string): Promise<WorkspaceRow | null>;
  getWorkspaceBySlug(slug: string): Promise<WorkspaceRow | null>;
  /** Workspaces a user is a member of (for membership-scoped authorization). */
  listWorkspacesForUser(userId: string): Promise<WorkspaceRow[]>;
  /** Add or update a user's workspace-scoped role (idempotent on the pair). */
  setWorkspaceMember(m: { workspaceId: string; userId: string; role: string; createdAt: number; managed?: boolean }): Promise<void>;
  removeWorkspaceMember(workspaceId: string, userId: string): Promise<boolean>;
  listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberRow[]>;
  getWorkspaceMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null>;
  /** Record a proven provider user identity (account-link callback). Replaces any
   * prior identity the user held for this config, and (re)assigns the provider id. */
  upsertExternalIdentity(i: { configId: string; provider: string; providerUserId: string; userId: string; login: string; verifiedAt: number }): Promise<void>;
  /** Resolve the local user who proved ownership of a provider user id (member sync). */
  findUserByExternalIdentity(configId: string, providerUserId: string): Promise<UserExternalIdentityRow | null>;
  /** A user's linked provider identities (profile page). */
  listExternalIdentitiesForUser(userId: string): Promise<UserExternalIdentityRow[]>;
  /** Unlink a user's identity for a config. Returns false if none existed. */
  deleteExternalIdentity(userId: string, configId: string): Promise<boolean>;
  /** Usage aggregate for a workspace: run counts by status + total artifact
   * bytes across its runs. For operator storage/usage visibility. */
  workspaceUsage(workspaceId: string): Promise<{ runsByStatus: Record<string, number>; artifactBytes: number }>;
  /** Bounded hub-summary aggregate (doc 34) for the given accessible workspaces:
   * non-archived project count, most-recent run activity, count of currently
   * active (queued/running) runs, and count of failed runs since `failedSinceMs`.
   * Two grouped queries regardless of workspace count — no per-workspace
   * round-trips. Keyed by workspace id. */
  workspaceSummaries(
    workspaceIds: string[],
    failedSinceMs: number,
  ): Promise<Map<string, { projectCount: number; lastActivityAt: number | null; activeCount: number; failedCount: number }>>;
}

/**
 * First-class credentials. Encrypted values are opaque to
 * the store. A credential has a stable `id` distinct from its human `name`;
 * pipelines reference it by name within a scope, the runtime resolves the value.
 */
export interface CredentialRepository {
  createCredential(c: {
    id: string;
    name: string;
    type: string;
    scopeKind: string;
    scopeRef?: string | null;
    provider?: string;
    valueEnc?: string | null;
    providerRef?: string | null;
    allowedWorkerLabels?: string[] | null;
    createdAt: number;
  }): Promise<void>;
  /** Replace a credential's value (rotation), keeping its stable id. */
  updateCredentialValue(id: string, valueEnc: string, at: number): Promise<boolean>;
  listCredentials(scope?: { scopeKind: string; scopeRef?: string | null }): Promise<CredentialRow[]>;
  getCredential(id: string): Promise<CredentialRow | null>;
  /** Resolve a credential by name within a scope (how IR references are looked up). */
  getCredentialByName(scopeKind: string, scopeRef: string | null, name: string): Promise<CredentialRow | null>;
  /** Restrict which worker labels may use this credential. `null` = unrestricted. */
  setCredentialWorkerLabels(id: string, labels: string[] | null, at: number): Promise<boolean>;
  /** Replace only the encrypted blob (key rotation — keeps id and timestamps). */
  reencryptCredentialValue(id: string, valueEnc: string): Promise<void>;
  deleteCredential(id: string): Promise<boolean>;
  /** Record that a credential was used (updates `last_used_at`). Never stores values. */
  touchCredentialUse(id: string, at: number): Promise<void>;
}

/** Users / API tokens. Tokens are stored hashed, never in plaintext. */
export interface IdentityRepository {
  addUser(u: { id: string; name: string; tokenHash: string; role: string; createdAt: number; passwordHash?: string | null; forcePasswordChange?: boolean; kind?: "human" | "service"; email?: string | null; locale?: "en" | "es" | null; workspaceScope?: string | null }): Promise<void>;
  /** Find a user by login email (case-insensitive), or null. */
  getUserByEmail(email: string): Promise<UserRow | null>;
  /** Rename a user (the caller enforces uniqueness). */
  setUserName(id: string, name: string): Promise<boolean>;
  /** Set or clear a user's login email (the caller enforces uniqueness). */
  setUserEmail(id: string, email: string | null): Promise<boolean>;
  setUserLocale(id: string, locale: "en" | "es" | null): Promise<boolean>;
  getUserByTokenHash(tokenHash: string): Promise<UserRow | null>;
  getUserByName(name: string): Promise<UserRow | null>;
  getUserBySessionTokenHash(tokenHash: string, now: number): Promise<UserRow | null>;
  getUser(id: string): Promise<UserRow | null>;
  listUsers(): Promise<UserRow[]>;
  /** Change a user's role; false if no such user. */
  setUserRole(id: string, role: string): Promise<boolean>;
  /** Replace a user's token hash (token rotation); false if no such user. */
  setUserTokenHash(id: string, tokenHash: string): Promise<boolean>;
  setUserPassword(id: string, passwordHash: string, forcePasswordChange: boolean): Promise<boolean>;
  addSession(s: SessionRow): Promise<void>;
  deleteSession(id: string): Promise<boolean>;
  deleteSessionByTokenHash(tokenHash: string): Promise<boolean>;
  deleteUserSessions(userId: string): Promise<number>;
  deleteExpiredSessions(now: number): Promise<number>;
  deleteUser(id: string): Promise<boolean>;
  countUsers(): Promise<number>;
}

/**
 * Multi-factor auth persistence. Exposes atomic challenge/recovery
 * consumption and TOTP counter advancement so single-use and replay-rejection
 * live in the store, not the control plane. All secrets are encrypted; recovery
 * codes are stored only as hashes.
 */
export interface MfaRepository {
  // --- methods (one active TOTP per user) ---
  getMfaMethod(userId: string): Promise<MfaMethodRow | null>;
  createMfaMethod(m: MfaMethodRow): Promise<void>;
  /** Activate a pending method (clears the pending expiry). false if not pending. */
  activateMfaMethod(id: string, verifiedAt: number): Promise<boolean>;
  /** Advance the TOTP counter only if strictly newer — atomically rejects replay. */
  advanceTotpCounter(id: string, counter: number): Promise<boolean>;
  deleteMfaMethods(userId: string): Promise<number>;
  /** Reap expired unverified methods (never affect login). */
  deleteExpiredPendingMethods(now: number): Promise<number>;
  /** Active TOTP methods for secret-key rotation ({@link MfaMethodRow.secretEnc}). */
  listActiveMfaSecrets(): Promise<{ id: string; secretEnc: string }[]>;
  setMfaSecret(id: string, secretEnc: string): Promise<boolean>;
  // --- recovery codes ---
  addRecoveryCodes(userId: string, codeHashes: string[], createdAt: number): Promise<void>;
  deleteRecoveryCodes(userId: string): Promise<number>;
  /** Consume one unused code atomically; false if already used or unknown. */
  consumeRecoveryCode(userId: string, codeHash: string, usedAt: number): Promise<boolean>;
  countUnusedRecoveryCodes(userId: string): Promise<number>;
  // --- login challenges ---
  createLoginChallenge(c: AuthChallengeRow): Promise<void>;
  getLoginChallenge(tokenHash: string, now: number): Promise<AuthChallengeRow | null>;
  /** The user's live challenge of a kind (for attempt tracking on wrong codes). */
  getUserChallenge(userId: string, kind: string, now: number): Promise<AuthChallengeRow | null>;
  /** Record a failed factor attempt; returns the new attempt count (-1 if gone). */
  bumpChallengeAttempts(id: string): Promise<number>;
  deleteChallenge(id: string): Promise<boolean>;
  deleteUserChallenges(userId: string): Promise<number>;
  deleteExpiredChallenges(now: number): Promise<number>;
  // --- session assurance ---
  getSessionByTokenHash(tokenHash: string, now: number): Promise<SessionRow | null>;
  /** Set the session's most-recent MFA method/verification, then rotate its token. */
  refreshSessionAssurance(id: string, authMethod: NonNullable<SessionRow["authMethod"]>, mfaVerifiedAt: number, newTokenHash: string): Promise<boolean>;
  clearSessionEnrollmentRequired(id: string): Promise<boolean>;
}

/** Worker inventory (registration + heartbeat + drain). */
export interface WorkerRepository {
  registerWorker(w: { id: string; host: string; pid: number; concurrency: number; labels: string[]; capabilities: string[]; version: string; protocol: number; startedAt: number; lastSeen: number; identity?: string | null; trusted?: boolean; trustedLabels?: string[]; proxyMode?: "inherit" | "disabled" | "custom" | null; proxyRevision?: number | null }): Promise<void>;
  heartbeatWorker(id: string, p: { active: number; lastSeen: number }): Promise<void>;
  listWorkers(): Promise<WorkerRow[]>;
  setWorkerDraining(id: string, draining: boolean): Promise<boolean>;
  getWorkerDraining(id: string): Promise<boolean>;
  removeWorker(id: string): Promise<boolean>;
}

/** Durable, server-owned worker identities. The token is only ever stored
 * as a sha256 hash; {@link verifyWorkerIdentity} is the single trust gate. */
export interface WorkerIdentityRepository {
  /** Mint or replace an identity (token hash + trusted labels). Idempotent on name. */
  upsertWorkerIdentity(i: { name: string; tokenHash: string; trustedLabels: string[]; createdAt: number }): Promise<void>;
  /** The single trust gate: returns the identity's trusted labels iff the name
   * exists, is not revoked, and the token hash matches; bumps `last_seen_at`.
   * Returns null otherwise (fail closed — unknown name, revoked, or wrong token). */
  verifyWorkerIdentity(name: string, tokenHash: string, now: number): Promise<{ name: string; trustedLabels: string[] } | null>;
  getWorkerIdentity(name: string): Promise<WorkerIdentityRow | null>;
  listWorkerIdentities(): Promise<WorkerIdentityRow[]>;
  /** Replace the trusted labels the server grants this identity. */
  setWorkerIdentityTrustedLabels(name: string, labels: string[]): Promise<boolean>;
  /** Issue a new token (keeps the trusted labels); the old token stops working. */
  rotateWorkerIdentityToken(name: string, tokenHash: string): Promise<boolean>;
  setWorkerIdentityRevoked(name: string, revoked: boolean): Promise<boolean>;
  deleteWorkerIdentity(name: string): Promise<boolean>;
}

/** Append-only audit log (no update/delete — immutable by interface). */
export interface AuditRepository {
  appendAudit(e: { at: number; actor: string; action: string; target: string; workspaceId?: string | null; details?: string | null }): Promise<void>;
  /** Newest first; `before` is a seq cursor (returns records with seq < before). */
  listAudit(opts?: { target?: string; actor?: string; workspaceId?: string; limit?: number; before?: number }): Promise<AuditRow[]>;
}

/** Small key/value store for control-plane metadata (e.g. the server's
 * worker-protocol version, stamped so a worker can refuse an incompatible peer). */
export interface MetaRepository {
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  /** Remove a key so {@link getMeta} returns null (the value falls back to its env/default). */
  deleteMeta(key: string): Promise<void>;
}

/** The single fleet-default outbound-proxy row. The password is stored
 * only as an encrypted blob; it is never returned through the API. */
export interface OutboundProxyRow {
  enabled: boolean;
  url: string | null;
  username: string | null;
  passwordEnc: string | null;
  noProxy: string[];
  source: "ui" | "file";
  revision: number;
  updatedAt: number;
  updatedBy: string;
}

export interface OutboundProxyRepository {
  /** The fleet-default proxy config, or null when never configured (direct). */
  getOutboundProxy(): Promise<OutboundProxyRow | null>;
  /** Upsert the single proxy row. The caller owns the `revision` value. */
  putOutboundProxy(row: OutboundProxyRow): Promise<OutboundProxyRow>;
}

/** The single fleet-default SMTP (email delivery) config row. The password is
 * stored only as an encrypted blob; it is never returned through the API. */
export interface SmtpConfigRow {
  enabled: boolean;
  host: string | null;
  port: number;
  tls: "starttls" | "tls" | "none";
  username: string | null;
  passwordEnc: string | null;
  fromAddress: string | null;
  replyTo: string | null;
  externalBaseUrl: string | null;
  timeoutMs: number;
  maxAttempts: number;
  /** JSON-serialized `{ perUserPerHour, perWorkspacePerHour, perInstancePerHour }`, or null. */
  rateLimitsJson: string | null;
  source: "ui" | "file";
  revision: number;
  updatedAt: number;
  updatedBy: string;
}

export interface SmtpConfigRepository {
  /** The fleet-default SMTP config, or null when never configured. */
  getSmtpConfig(): Promise<SmtpConfigRow | null>;
  /** Upsert the single SMTP row. The caller owns the `revision` value. */
  putSmtpConfig(row: SmtpConfigRow): Promise<SmtpConfigRow>;
}

/** An admin-authored, instance-wide announcement rendered as a Markdown banner to
 * every signed-in user. Optional `startsAt`/`endsAt` bound its visibility window. */
export interface AnnouncementRow {
  id: string;
  /** Optional heading shown above the body. */
  title: string | null;
  body: string;
  level: "info" | "warning" | "critical";
  enabled: boolean;
  dismissible: boolean;
  /** Higher shows first. */
  priority: number;
  /** Role names this announcement targets; empty = everyone. */
  targetRoles: string[];
  startsAt: number | null;
  endsAt: number | null;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  updatedBy: string;
}

export interface AnnouncementRepository {
  /** All announcements, newest first (admin management view). */
  listAnnouncements(): Promise<AnnouncementRow[]>;
  /** Enabled announcements whose schedule window contains `now` (the banner read). */
  listActiveAnnouncements(now: number): Promise<AnnouncementRow[]>;
  getAnnouncement(id: string): Promise<AnnouncementRow | null>;
  insertAnnouncement(row: AnnouncementRow): Promise<AnnouncementRow>;
  /** Patch mutable fields; returns the updated row, or null when `id` is unknown. */
  updateAnnouncement(id: string, patch: Partial<Omit<AnnouncementRow, "id" | "createdAt" | "createdBy">>): Promise<AnnouncementRow | null>;
  deleteAnnouncement(id: string): Promise<boolean>;
}

/** Collected run outputs: bytes live in the shared per-run artifacts dir;
 * this records their integrity metadata so any process can list/retrieve them. */
export interface ArtifactRepository {
  addArtifact(a: { runId: string; stageId: string; name: string; sizeBytes: number; sha256: string; createdAt: number }): Promise<void>;
  listArtifacts(runId: string): Promise<ArtifactRow[]>;
  /** Aggregate artifact storage usage (count + total bytes) across all runs. */
  artifactUsage(): Promise<{ count: number; bytes: number }>;
}

/**
 * A connected source-control provider installation. Belongs to
 * exactly one workspace. Sensitive material (app private key, client secret,
 * webhook secret) is **never** stored here — only credential references
 * (`credentialId`, `webhookSecretCredentialId`) resolved through the
 * credential system. `permissions` and diagnostic metadata are parsed JSON.
 */
export interface ProviderInstallationRow {
  id: string;
  workspaceId: string;
  /** Provider adapter key, e.g. `github`, `gitlab`, `fake`. */
  provider: string;
  /** The specific app config this installation belongs to (multiple app configurations).
   * Backfilled to `provider` for older single-app rows / the default app. */
  configId: string;
  /** The provider's own installation id (e.g. a GitHub App installation id). */
  providerInstallationId: string;
  accountId: string;
  accountLogin: string;
  /** `user` | `organization` | `group` (provider-neutral). */
  accountType: string;
  /** Self-managed provider base URL (GitLab/GHE), or null for the SaaS default. */
  baseUrl: string | null;
  /** `pending` | `active` | `suspended` | `degraded` | `revoked`. */
  state: string;
  /** Granted permissions the provider reports (e.g. `{ contents: "read" }`). */
  permissions: Record<string, string>;
  /** `all` | `selected` — whether the installation sees all repos or a subset. */
  repositorySelection: string;
  /** Credential reference for the installation's auth material (never the secret). */
  credentialId: string | null;
  /** Credential reference for the webhook signing secret (never the secret). */
  webhookSecretCredentialId: string | null;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
  lastSyncAt: number | null;
  /** Auto-onboarding: scan this org's repos and auto-create branch-projects
   * for those whose branch tip contains the pipeline file. */
  autoScanEnabled: boolean;
  /** Pipeline file to look for (NULL → instance default `pipeline.ts`). */
  pipelinePath: string | null;
  /** Optional include-glob to bound which branches are scanned (NULL → all, capped). */
  branchFilter: string | null;
  lastScanAt: number | null;
  /** Per-PR auto-onboarding: discover open PRs/MRs and auto-create branch-projects
   * for those whose head contains the pipeline file. Independent of `autoScanEnabled`. */
  discoverPullRequests: boolean;
  /** Org-member→workspace-member mapping: sync the org's members into its workspace. */
  syncMembers: boolean;
  /** Account/namespace avatar URL the provider reports (hotlinked, never stored locally). */
  avatarUrl: string | null;
}

/** A repository discovered through a provider installation.
 * Identity is the immutable `providerRepositoryId`, not the mutable name/URL. */
export interface ProviderRepositoryRow {
  id: string;
  installationId: string;
  providerRepositoryId: string;
  owner: string;
  name: string;
  fullName: string;
  cloneUrl: string;
  webUrl: string;
  defaultBranch: string | null;
  visibility: string | null;
  archived: boolean;
  /** Provider-specific diagnostic metadata; core behavior must not depend on it. */
  metadata: Record<string, unknown>;
  lastSyncedAt: number;
}

/** Links a FlowWright project to one provider repository by immutable id.
 * The trigger policy (provider-neutral push/PR/tag filters) lives alongside it. */
export interface ProjectRepositoryLinkRow {
  projectId: string;
  workspaceId: string;
  installationId: string;
  providerRepositoryId: string;
  defaultBranch: string | null;
  pipelinePath: string;
  /** Parsed trigger policy (provider-neutral), or null = no provider-triggered runs. */
  triggers: unknown | null;
  /** The branch this link tracks (multibranch). NULL = repo-level/manual link. */
  branch: string | null;
  /** True when the auto-onboarding scan owns this link (the only kind it auto-prunes). */
  managed: boolean;
  /** Branch tip SHA at the last successful scan (skip re-probing an unchanged branch). */
  lastScanSha: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A commit's metadata, keyed by `(providerRepositoryId, sha)`. */
export interface CommitRow {
  providerRepositoryId: string;
  sha: string;
  /** Commit subject line. */
  message: string;
  authorName: string | null;
  authorEmail: string | null;
  authoredAt: number | null;
  fetchedAt: number;
}

/** A durable record of one received provider webhook delivery (domain
 * shape; durable ingestion + processing land in). Idempotency key is
 * `(provider, providerDeliveryId)`. Never stores signatures, tokens, or payloads. */
export interface ProviderDeliveryRow {
  id: string;
  installationId: string | null;
  provider: string;
  providerDeliveryId: string;
  eventType: string;
  signatureValid: boolean;
  /** `received` | `processed` | `skipped` | `failed`. */
  status: string;
  receivedAt: number;
  processedAt: number | null;
  attemptCount: number;
  lastError: string | null;
  /** The parsed, non-sensitive normalized `SourceControlEvent`, enabling
   * idempotent re-processing/reconciliation without re-fetching the payload; null
   * for a delivery that failed before/at normalization. */
  event: unknown | null;
}

/** An instance-level source-control provider *app* registration: the
 * GitHub App or GitLab OAuth application the whole server uses, moved out of the
 * config file into this admin-managed, DB-backed resource so the provider registry
 * is built from the DB and rebuilt at runtime. One row per provider name. Secrets
 * (private key, webhook secret, client secret) are never stored here — only
 * `secretCredentialId`, an instance-scoped encrypted credential. */
export interface SourceControlProviderConfigRow {
  /** Surrogate id (multiple app configurations) — the registry/webhook/installation key.
   * Backfilled to `provider` for the single older single-app row per provider. */
  id: string;
  /** Provider adapter key, e.g. `github`, `gitlab`. Non-unique (many apps per type). */
  provider: string;
  /** Admin-facing label distinguishing two apps of the same provider (optional). */
  label: string | null;
  enabled: boolean;
  /** GitHub App id (github only). */
  appId: string | null;
  /** GitHub App URL handle for the install redirect (github only). */
  appSlug: string | null;
  /** OAuth client id (github optional, gitlab required). */
  clientId: string | null;
  /** Self-managed provider base URL (GHE / self-hosted GitLab), or null for SaaS. */
  baseUrl: string | null;
  /** Reference to the instance-scoped credential holding the encrypted secret blob. */
  secretCredentialId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** CRUD for instance-level source-control provider app configs. Admin-only
 * at the service layer; the registry is rebuilt after every write. */
export interface SourceControlProviderConfigRepository {
  getProviderConfig(id: string): Promise<SourceControlProviderConfigRow | null>;
  listProviderConfigs(): Promise<SourceControlProviderConfigRow[]>;
  /** Insert or replace an app config, keyed by surrogate `id` (multiple app configurations).
   * The service owns id generation (create) and passes the existing id (update). */
  upsertProviderConfig(c: {
    id: string;
    provider: string;
    label?: string | null;
    enabled: boolean;
    appId?: string | null;
    appSlug?: string | null;
    clientId?: string | null;
    baseUrl?: string | null;
    secretCredentialId?: string | null;
    createdAt: number;
    updatedAt: number;
  }): Promise<void>;
  deleteProviderConfig(id: string): Promise<boolean>;
}

/** Source-control provider integrations: installations,
 * discovered repositories, project↔repository links, and webhook deliveries.
 * Every record is workspace-scoped (installations directly; repositories,
 * links, and deliveries transitively via `installationId`). Named to avoid
 * collision with the domain's own "provider repositories". */
export interface SourceControlRepository {
  createProviderInstallation(i: {
    id: string;
    workspaceId: string;
    provider: string;
    /** App config this installation belongs to; defaults to `provider`. */
    configId?: string | null;
    providerInstallationId: string;
    accountId: string;
    accountLogin: string;
    accountType: string;
    baseUrl?: string | null;
    state: string;
    permissions: Record<string, string>;
    repositorySelection: string;
    credentialId?: string | null;
    webhookSecretCredentialId?: string | null;
    createdBy?: string | null;
    createdAt: number;
    autoScanEnabled?: boolean;
    pipelinePath?: string | null;
    branchFilter?: string | null;
    discoverPullRequests?: boolean;
    syncMembers?: boolean;
    avatarUrl?: string | null;
  }): Promise<void>;
  /** Update mutable installation fields on sync/reconcile. Returns false if absent. */
  updateProviderInstallation(id: string, p: { accountLogin: string; accountType: string; state: string; permissions: Record<string, string>; repositorySelection: string; avatarUrl: string | null; updatedAt: number }): Promise<boolean>;
  /** Transition installation lifecycle state (active/suspended/degraded/revoked). */
  setProviderInstallationState(id: string, state: string, updatedAt: number): Promise<boolean>;
  /** Record a successful sync timestamp. */
  touchProviderInstallationSync(id: string, at: number): Promise<void>;
  /** Set the auto-onboarding scan config for an installation. The per-PR / member-sync
   * toggles are optional: `undefined` leaves the stored value unchanged. */
  setProviderInstallationScan(id: string, p: { autoScanEnabled: boolean; pipelinePath: string | null; branchFilter: string | null; discoverPullRequests?: boolean; syncMembers?: boolean; updatedAt: number }): Promise<boolean>;
  /** Record a successful auto-onboarding scan timestamp. */
  touchProviderInstallationScan(id: string, at: number): Promise<void>;
  getProviderInstallation(id: string): Promise<ProviderInstallationRow | null>;
  /** Resolve the local installation for a provider's own installation id, scoped to
   * the app `configId` (multiple app configurations — two apps can see the same account). */
  findInstallationByProviderInstallationId(configId: string, providerInstallationId: string): Promise<ProviderInstallationRow | null>;
  /** Resolve the local installation that owns a discovered repository, scoped to the
   * app `configId` (GitLab webhooks identify the project, not the installation). */
  findInstallationByRepository(configId: string, providerRepositoryId: string): Promise<ProviderInstallationRow | null>;
  listWorkspaceInstallations(workspaceId: string): Promise<ProviderInstallationRow[]>;
  /** All installations, oldest `last_sync_at` first (reconciler sweep). */
  listProviderInstallations(opts?: { limit?: number }): Promise<ProviderInstallationRow[]>;
  /** Delete an installation and its discovered repositories. Returns false if absent. */
  deleteProviderInstallation(id: string): Promise<boolean>;
  /** Number of repositories currently synced for an installation. */
  countInstallationRepositories(installationId: string): Promise<number>;
  /** Replace the installation's repository set atomically (upsert present, drop
   * missing) — the sync primitive. */
  syncProviderRepositories(installationId: string, repos: Array<{ id: string; providerRepositoryId: string; owner: string; name: string; fullName: string; cloneUrl: string; webUrl: string; defaultBranch?: string | null; visibility?: string | null; archived?: boolean; metadata?: Record<string, unknown> }>, syncedAt: number): Promise<void>;
  listInstallationRepositories(installationId: string, opts?: { query?: string; limit?: number; offset?: number }): Promise<ProviderRepositoryRow[]>;
  getProviderRepository(installationId: string, providerRepositoryId: string): Promise<ProviderRepositoryRow | null>;
  createProjectRepositoryLink(l: { projectId: string; workspaceId: string; installationId: string; providerRepositoryId: string; defaultBranch?: string | null; pipelinePath: string; triggers?: unknown | null; branch?: string | null; managed?: boolean; lastScanSha?: string | null; createdAt: number }): Promise<void>;
  getProjectRepositoryLink(projectId: string): Promise<ProjectRepositoryLinkRow | null>;
  /** The link for a given installation+repository (event routing / duplicate check). */
  findLinkForRepository(installationId: string, providerRepositoryId: string): Promise<ProjectRepositoryLinkRow | null>;
  /** The link for a given installation+repository+branch (multibranch routing);
   * an exact-branch match, else the repo-level (`branch IS NULL`) link. */
  findLinkForRepositoryBranch(installationId: string, providerRepositoryId: string, branch: string): Promise<ProjectRepositoryLinkRow | null>;
  /** All links for an installation (auto-onboarding scan: what exists, for prune). */
  listLinksForInstallation(installationId: string): Promise<ProjectRepositoryLinkRow[]>;
  /** Update a link's last-scanned branch tip SHA. */
  setLinkScanSha(projectId: string, sha: string | null): Promise<boolean>;
  /** Reassign every run from one project to another (merging branch-projects into a
   * single repo project). Returns the number of runs moved. */
  reassignRunsProject(fromProjectId: string, toProjectId: string): Promise<number>;
  /** All repository links in a workspace (repo-first onboarding: which repos are
   * already linked to a project). */
  listWorkspaceRepositoryLinks(workspaceId: string): Promise<ProjectRepositoryLinkRow[]>;
  /** Replace a link's trigger policy. Returns false if the link is absent. */
  setProjectRepositoryLinkTriggers(projectId: string, triggers: unknown | null, at: number): Promise<boolean>;
  deleteProjectRepositoryLink(projectId: string): Promise<boolean>;
  insertProviderDelivery(d: { id: string; installationId?: string | null; provider: string; providerDeliveryId: string; eventType: string; signatureValid: boolean; status: string; receivedAt: number; event?: unknown }): Promise<void>;
  getProviderDeliveryByProviderId(provider: string, providerDeliveryId: string): Promise<ProviderDeliveryRow | null>;
  getProviderDelivery(id: string): Promise<ProviderDeliveryRow | null>;
  listWorkspaceDeliveries(workspaceId: string, opts?: { limit?: number; before?: number }): Promise<ProviderDeliveryRow[]>;
  /** Deliveries eligible for (re)processing by the reconciler: `received`
   * (missed inline processing) or `failed` under the attempt ceiling. Oldest first. */
  listPendingDeliveries(opts: { maxAttempts: number; receivedBefore: number; limit?: number }): Promise<ProviderDeliveryRow[]>;
  updateProviderDeliveryStatus(id: string, p: { status: string; processedAt?: number | null; attemptCount: number; lastError?: string | null }): Promise<boolean>;
  /** Consume a single-use install-state nonce: returns true if newly consumed,
   * false if it was already used (a replayed OAuth/App callback). */
  consumeInstallStateNonce(nonce: string, expiresAt: number): Promise<boolean>;
  /** Prune expired consumed install-state nonces. Returns the count removed. */
  pruneInstallStateNonces(now: number): Promise<number>;
  /** Upsert commit metadata (commit-history backfill). */
  upsertCommits(rows: CommitRow[]): Promise<void>;
  /** The commit backing a run's `git_sha`, joined through its project's repository
   * link. Null if the run has no git_sha, no link, or the commit isn't fetched yet. */
  getCommitForRun(runId: string): Promise<CommitRow | null>;
  /** Distinct (repository, sha) pairs runs reference but `commits` has no row for yet
   * (commit-history backfill queue). */
  listRunShasMissingCommit(limit: number): Promise<Array<{ providerRepositoryId: string; sha: string }>>;
}

/**
 * The aggregate store: every domain repository plus connection lifecycle. The
 * SQLite implementation satisfies all of these; consumers that only touch one
 * domain should depend on that repository interface instead of `RunStore`.
 */
/** Result of an advisory-lock attempt: whether the critical section ran. */
export type AdvisoryLockResult<T> = { ran: true; value: T } | { ran: false };

/**
 * Cross-process mutual exclusion keyed by an opaque string. Serializes work that
 * must not run concurrently across control-plane replicas: SCM reconciler ticks
 * (`wait: false` — skip when a peer holds it) and OAuth refresh-token rotation
 * (`wait: true` — block, then re-read the freshly rotated token). Postgres uses
 * session advisory locks; SQLite (single node) uses an in-process keyed mutex.
 */
export interface LockRepository {
  withAdvisoryLock<T>(key: string, fn: () => Promise<T>, opts?: { wait?: boolean }): Promise<AdvisoryLockResult<T>>;
}

export interface RunStore
  extends RunRepository,
    EventRepository,
    ProjectRepository,
    WorkspaceRepository,
    CredentialRepository,
    IdentityRepository,
    MfaRepository,
    WorkerRepository,
    WorkerIdentityRepository,
    AuditRepository,
    MetaRepository,
    OutboundProxyRepository,
    SmtpConfigRepository,
    AnnouncementRepository,
    SourceControlRepository,
    SourceControlProviderConfigRepository,
    LockRepository,
    ArtifactRepository {
  /** Write a consistent snapshot of the database to `destPath` (backup).
   * Safe to call while the store is live (SQLite `VACUUM INTO`). */
  backup(destPath: string): Promise<void>;
  close(): Promise<void>;
}


/**
 * Open (creating if needed) a SQLite-backed run store. Rejects with a clear
 * message when `node:sqlite` is unavailable (Node < 24 without the flag).
 */
export async function openRunStore(path: string): Promise<RunStore> {
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = nodeRequire("node:sqlite") as typeof import("node:sqlite");
  } catch {
    throw new Error("run history requires Node >= 24 (or Node 22 with --experimental-sqlite)");
  }

  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new sqlite.DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  // Bring the schema to the latest version via explicit, gated migrations
  // (CP-0006). A no-op once the database is already current.
  runMigrations(db);

  // Write-transaction seam. `BEGIN IMMEDIATE` takes the write lock up
  // front so concurrent claimers serialize; commit on success, roll back and
  // rethrow on error. Claim/cancel/prune express the *intent* ("run this inside a
  // write transaction") through this one helper rather than open-coding SQLite's
  // BEGIN/COMMIT/ROLLBACK — the single place a non-SQLite store (e.g.
  // PostgreSQL `FOR UPDATE SKIP LOCKED`) reimplements transaction control.
  const tx = <T>(body: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw e;
    }
  };

  // Synchronous query seam mirroring the PostgreSQL store's `rows`/`one`/`run`
  // helpers, so shared statements read the same on both sides. Kept sync:
  // `tx()` bodies must not yield between BEGIN IMMEDIATE and COMMIT.
  type SqlRow = Record<string, unknown>;
  type SqlParams = Array<string | number | bigint | null | Uint8Array>;
  const all = (sql: string, params: unknown[] = []): SqlRow[] => db.prepare(sql).all(...(params as SqlParams)) as SqlRow[];
  const get = (sql: string, params: unknown[] = []): SqlRow | undefined => db.prepare(sql).get(...(params as SqlParams)) as SqlRow | undefined;
  const exec = (sql: string, params: unknown[] = []): number => Number(db.prepare(sql).run(...(params as SqlParams)).changes);

  // In-process keyed mutex backing `withAdvisoryLock`. SQLite is single-node, so
  // there is no cross-replica peer to coordinate with — this only dedupes work
  // that overlaps within this one process (a slow reconciler tick, concurrent
  // token refreshes). The check-and-set below is atomic: JS is single-threaded and
  // there is no `await` between the `while` exit and the `set`.
  const advisoryLocks = new Map<string, Promise<void>>();

  return {
    async withAdvisoryLock(key, fn, opts) {
      while (advisoryLocks.has(key)) {
        if (opts?.wait !== true) return { ran: false };
        await advisoryLocks.get(key)?.catch(() => {});
      }
      let release!: () => void;
      advisoryLocks.set(key, new Promise<void>((res) => (release = res)));
      try {
        return { ran: true, value: await fn() };
      } finally {
        advisoryLocks.delete(key);
        release();
      }
    },
    async startRun(r) {
      // Upsert: a run may already exist as `queued` (enqueued by the worker
      // queue); flip it to `running` and stamp the real start time/metadata.
      exec(SQL.startRun, [r.id, r.pipeline, r.startedAt, r.gitBranch ?? null, r.gitSha ?? null, r.projectId ?? null, r.projectId ?? null, r.triggeredBy ?? null]);
    },
    async enqueueRun(r) {
      const reqLabels = r.routing?.requiredLabels ?? [];
      const reqCaps = r.routing?.requiredCapabilities ?? [];
      const prefLabels = r.routing?.preferredLabels ?? [];
      const s = r.source;
      // Atomically claim the next per-project run number (node:sqlite is synchronous,
      // so nothing interleaves between this and the insert).
      const counted = get(SQL.claimRunNumber, [r.projectId]);
      const runNumber = counted?.run_counter != null ? num(counted.run_counter) : null;
      exec(SQL.enqueueRun, [
        r.id,
        r.pipeline,
        r.queuedAt,
        r.projectId,
        runNumber,
        r.projectId,
        r.triggeredBy ?? null,
        reqLabels.length > 0 ? JSON.stringify(reqLabels) : null,
        reqCaps.length > 0 ? JSON.stringify(reqCaps) : null,
        r.priority ?? 0,
        prefLabels.length > 0 ? JSON.stringify(prefLabels) : null,
        r.kind ?? null,
        r.gitBranch ?? s?.headRef ?? null,
        s?.sha ?? null,
        s?.provider ?? null,
        s?.configId ?? s?.provider ?? null,
        s?.repositoryId ?? null,
        s?.eventType ?? null,
        s?.ref ?? null,
        s?.changeNumber ?? null,
        s?.deliveryId ?? null,
      ]);
    },
    async getRunByDeliveryId(deliveryId) {
      const row = get(SQL.getRunByDeliveryId, [deliveryId]);
      return row ? toRun(row) : null;
    },
    async setRunCheckReported(runId, checkRunId, state) {
      exec(SQL.setRunCheckReported, [checkRunId, state, runId]);
    },
    async setRunStatusReported(runId, state) {
      exec(SQL.setRunStatusReported, [state, runId]);
    },
    async listRunsNeedingStatusReport(opts) {
      return all(SQL.listRunsNeedingStatusReport, [opts.since, opts.limit ?? 100]).map(toRun);
    },
    async requeueRun(id) {
      exec(SQL.requeueRun, [id]);
    },
    async pendingRuns() {
      return all(SQL.pendingRuns).map((row) => ({ id: String(row.id), projectId: String(row.project_id) }));
    },
    async claimNextRun({ workerId, labels, capabilities, leaseMs, now }) {
      return tx(() => {
        // Scan queued runs (bounded window) ordered by priority then FIFO,
        // and pick the run this worker should run. A worker is *compatible* only if
        // it advertises every requiredLabel/requiredCapability — that hard guarantee
        // is never relaxed. Beyond it, scheduling applies, all inside BEGIN IMMEDIATE
        // (workers serialize), so the counts/inventory it reads are a consistent snapshot:
        // • per-project concurrency cap: skip a run whose project already has
        // max_concurrency runs going — head-of-line-free (other projects still claim);
        // • priority: higher priority first (SQL order), FIFO within a priority tier;
        // • soft affinity: within the top reachable priority tier, prefer a run whose
        // preferredLabels this worker satisfies over an older non-affine one.
        const haveLabels = new Set(labels);
        const haveCaps = new Set(capabilities);
        const compatible = (run: RunRow): boolean =>
          run.requiredLabels.every((l) => haveLabels.has(l)) && run.requiredCapabilities.every((c) => haveCaps.has(c));
        const affine = (run: RunRow): boolean => run.preferredLabels.length > 0 && run.preferredLabels.every((l) => haveLabels.has(l));

        // Committed running-run count per project (for the concurrency cap).
        const running = new Map<string, number>();
        for (const c of db.prepare("SELECT project_id AS pid, COUNT(*) AS n FROM runs WHERE status = 'running' AND project_id IS NOT NULL GROUP BY project_id").all()) {
          const rec = c as Record<string, unknown>;
          running.set(String(rec.pid), num(rec.n));
        }
        // Committed running-run count per workspace (workspace concurrency cap).
        const wsRunning = new Map<string, number>();
        for (const c of db.prepare("SELECT workspace_id AS wid, COUNT(*) AS n FROM runs WHERE status = 'running' AND workspace_id IS NOT NULL GROUP BY workspace_id").all()) {
          const rec = c as Record<string, unknown>;
          wsRunning.set(String(rec.wid), num(rec.n));
        }

        //  fleet-aware scheduling, configured server-side via `meta` (absent →
        // off). All read inside this txn, so the inventory/counts are consistent.
        const readMeta = (key: string): unknown => {
          const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Record<string, unknown> | undefined;
          if (row === undefined) return undefined;
          try { return JSON.parse(String(row.value)); } catch { return undefined; }
        };
        const spec = readMeta(META_SPECIALIZED) as { labels?: string[]; capabilities?: string[] } | undefined;
        const specLabels = new Set(spec?.labels ?? []);
        const specCaps = new Set(spec?.capabilities ?? []);
        const isSpecialist = (ls: string[], cs: string[]): boolean => ls.some((l) => specLabels.has(l)) || cs.some((c) => specCaps.has(c));
        // Specialized-worker preservation: if THIS worker is a specialist, find live
        // non-specialist workers with a free slot — a generic run they can take is
        // deferred so this specialist stays free for work that needs its specialty.
        const meSpecialist = (specLabels.size > 0 || specCaps.size > 0) && isSpecialist(labels, capabilities);
        const alts: Array<{ labels: Set<string>; caps: Set<string> }> = [];
        if (meSpecialist) {
          for (const w of db.prepare("SELECT * FROM workers WHERE id != ?").all(workerId)) {
            const wr = toWorker(w as Record<string, unknown>);
            const free = wr.concurrency - wr.active > 0;
            const live = !wr.draining && now - wr.lastSeen <= WORKER_FRESH_MS;
            if (free && live && !isSpecialist(wr.labels, wr.capabilities)) {
              alts.push({ labels: new Set([...wr.labels, ...wr.trustedLabels]), caps: new Set(wr.capabilities) });
            }
          }
        }
        const altCanRun = (run: RunRow): boolean =>
          alts.some((a) => run.requiredLabels.every((l) => a.labels.has(l)) && run.requiredCapabilities.every((c) => a.caps.has(c)));

        // Pool quotas: cap the number of concurrently-running runs that require a
        // given label. Count running runs per quota'd label (committed snapshot).
        const quotas = readMeta(META_POOL_QUOTAS) as Record<string, number> | undefined;
        const poolRunning = new Map<string, number>();
        if (quotas !== undefined && Object.keys(quotas).length > 0) {
          for (const r of db.prepare("SELECT required_labels FROM runs WHERE status = 'running' AND required_labels IS NOT NULL").all()) {
            for (const l of strArray((r as Record<string, unknown>).required_labels)) {
              if (quotas[l] !== undefined) poolRunning.set(l, (poolRunning.get(l) ?? 0) + 1);
            }
          }
        }
        const overPoolQuota = (run: RunRow): boolean =>
          quotas !== undefined && run.requiredLabels.some((l) => quotas[l] !== undefined && (poolRunning.get(l) ?? 0) >= quotas[l]!);

        const rows = db
          .prepare(`SELECT r.*, p.max_concurrency AS proj_max_concurrency, w.max_concurrency AS ws_max_concurrency FROM runs r LEFT JOIN projects p ON r.project_id = p.id LEFT JOIN workspaces w ON r.workspace_id = w.id WHERE r.status = 'queued' AND r.project_id IS NOT NULL ORDER BY r.priority DESC, r.started_at ASC LIMIT ${CLAIM_SCAN_WINDOW}`)
          .all();

        let chosen: RunRow | null = null;
        for (const raw of rows) {
          const rec = raw as Record<string, unknown>;
          const run = toRun(rec);
          if (!compatible(run)) continue;
          // Per-project concurrency cap: defer (don't block other projects).
          const max = numOrNull(rec.proj_max_concurrency);
          if (max !== null && (running.get(run.projectId!) ?? 0) >= max) continue;
          // Per-workspace concurrency cap: defer a run whose workspace is at capacity.
          const wsMax = numOrNull(rec.ws_max_concurrency);
          if (wsMax !== null && run.workspaceId !== null && (wsRunning.get(run.workspaceId) ?? 0) >= wsMax) continue;
          //  pool quota: defer a run whose label-pool is at its concurrent cap.
          if (overPoolQuota(run)) continue;
          //  preservation: a specialist defers a generic run another live
          // non-specialist worker can take (a run needing the specialty is never
          // deferred, and we only defer when real alternative capacity exists).
          if (meSpecialist && !isSpecialist(run.requiredLabels, run.requiredCapabilities) && altCanRun(run)) continue;

          if (chosen === null) {
            chosen = run; // first eligible = highest priority, oldest within it
            if (affine(run)) break; // already the best: top priority + affine
            continue; // keep scanning this tier for an affine peer
          }
          if (run.priority !== chosen.priority) break; // fell to a lower tier → keep chosen
          if (affine(run)) {
            chosen = run; // soft affinity wins within the tier (required-match still held)
            break;
          }
        }

        if (chosen === null) return null;
        db.prepare("UPDATE runs SET status = 'running', started_at = ?, worker_id = ?, leased_until = ? WHERE id = ?").run(now, workerId, now + leaseMs, chosen.id);
        return { ...chosen, status: "running", startedAt: now };
      });
    },
    async heartbeatRun(id, workerId, leasedUntil) {
      exec(SQL.heartbeatRun, [leasedUntil, id, workerId]);
    },
    async reapExpiredRuns(now) {
      // Requeue claimable runs whose lease lapsed (crashed worker) or was never
      // set (legacy interrupted run). Local non-project runs are left alone.
      return exec(SQL.reapExpiredRuns, [now]);
    },
    async countQueued() {
      return num(get(SQL.countQueued)!.n);
    },
    async listQueuedRunsWithRouting() {
      return all(SQL.listQueuedRunsWithRouting).map(toRun);
    },
    async queuePosition(id) {
      return num(get(SQL.queuePosition, [id])!.n);
    },
    async requestCancel(id, now) {
      return tx(() => {
        const row = get(SQL.getRunStatus, [id]);
        if (row === undefined) return null;
        const status = String(row.status);
        if (status === "queued") {
          // No worker holds it — terminate now.
          exec(SQL.cancelQueuedRun, [now, id]);
          return { outcome: "cancelled", status: "cancelled" };
        }
        if (status === "running") {
          exec(SQL.markCancelRequested, [id]);
          return { outcome: "cancelling", status: "running" };
        }
        return { outcome: "already-terminal", status };
      });
    },
    async isCancelRequested(id) {
      const row = get(SQL.getCancelRequested, [id]);
      return row !== undefined && num(row.cancel_requested ?? 0) === 1;
    },
    async appendRunEvent(e) {
      // Single atomic statement: the sequence subquery + insert can't interleave
      // for one run (exactly one worker holds the lease and appends its events).
      exec(SQL.appendRunEvent, [e.runId, e.runId, e.type, e.emittedAt, e.workerId ?? null, JSON.stringify(e.payload ?? null)]);
    },
    async getRunEvents(runId, after = 0, limit = 2000) {
      return all(SQL.getRunEvents, [runId, after, limit]).map(toStoredEvent);
    },
    async lastEventSequence(runId) {
      return num(get(SQL.lastEventSequence, [runId])!.n);
    },
    async saveRunPlan(runId, plan) {
      exec(SQL.saveRunPlan, [runId, plan]);
    },
    async getRunPlan(runId) {
      const row = get(SQL.getRunPlan, [runId]);
      return row ? String(row.plan) : null;
    },
    async finishRun(id, p) {
      // Keep worker_id (which worker ran it — shown in the UI); only the lease is cleared.
      exec(SQL.finishRun, [p.status, p.exitCode, p.finishedAt, p.durationMs, id]);
    },
    async addStage(s) {
      exec(SQL.addStage, [s.runId, s.stageId, s.name, s.status, s.durationMs, s.attempts, s.orderIndex, s.startedAt, s.finishedAt]);
    },
    async listRuns(limit = 50) {
      return all(SQL.listRuns, [limit]).map(toRun);
    },
    async listRunsForWorkspaces(workspaceIds, limit = 50) {
      if (workspaceIds.length === 0) return [];
      const marks = workspaceIds.map(() => "?").join(", ");
      return db.prepare(`SELECT * FROM runs WHERE workspace_id IN (${marks}) ORDER BY started_at DESC LIMIT ?`).all(...workspaceIds, limit).map((r) => toRun(r as Record<string, unknown>));
    },
    async listRunsByWorkspace(workspaceId, filters = {}, opts = {}) {
      const where = ["workspace_id = ?"];
      const args: (string | number)[] = [workspaceId];
      if (filters.projectId !== undefined) { where.push("project_id = ?"); args.push(filters.projectId); }
      if (filters.status !== undefined) { where.push("status = ?"); args.push(filters.status); }
      if (filters.branch !== undefined) { where.push("git_branch = ?"); args.push(filters.branch); }
      if (filters.changeNumber !== undefined) { where.push("sc_change_number = ?"); args.push(filters.changeNumber); }
      if (filters.trigger !== undefined) { where.push("triggered_by = ?"); args.push(filters.trigger); }
      if (filters.from !== undefined) { where.push("started_at >= ?"); args.push(filters.from); }
      if (filters.to !== undefined) { where.push("started_at <= ?"); args.push(filters.to); }
      return db
        .prepare(`SELECT * FROM runs WHERE ${where.join(" AND ")} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
        .all(...args, opts.limit ?? 50, opts.offset ?? 0)
        .map((r) => toRun(r as Record<string, unknown>));
    },
    async listProjectRefs(projectId) {
      // One row per ref (branch, or pr/N / mr/N for a PR) with its latest run + total count.
      const refExpr = "CASE WHEN sc_change_number IS NOT NULL THEN (CASE WHEN sc_provider = 'gitlab' THEN 'mr/' ELSE 'pr/' END || sc_change_number) ELSE git_branch END";
      const rows = db.prepare(
        `WITH r AS (SELECT *, ${refExpr} AS ref FROM runs WHERE project_id = ?)
         SELECT g.ref AS ref, g.total AS total, g.max_started AS last_started_at,
                latest.id AS last_run_id, latest.status AS last_status, latest.finished_at AS last_finished_at,
                latest.sc_change_number AS change_number, latest.git_branch AS branch
         FROM (SELECT ref, COUNT(*) AS total, MAX(started_at) AS max_started FROM r WHERE ref IS NOT NULL GROUP BY ref) g
         JOIN r latest ON latest.ref = g.ref AND latest.started_at = g.max_started
         GROUP BY g.ref
         ORDER BY g.max_started DESC`,
      ).all(projectId) as Array<Record<string, unknown>>;
      return rows.map((r) => {
        const changeNumber = r.change_number === null || r.change_number === undefined ? null : Number(r.change_number);
        return {
          ref: String(r.ref),
          kind: changeNumber !== null ? ("pull_request" as const) : ("branch" as const),
          branch: changeNumber !== null ? null : strOrNull(r.branch),
          changeNumber,
          total: Number(r.total),
          lastRunId: String(r.last_run_id),
          lastStatus: String(r.last_status),
          lastFinishedAt: r.last_finished_at === null || r.last_finished_at === undefined ? null : Number(r.last_finished_at),
          lastStartedAt: Number(r.last_started_at),
        };
      });
    },
    async getRun(id) {
      const row = get(SQL.getRun, [id]);
      return row ? toRun(row) : null;
    },
    async getRunByProjectNumber(projectId, runNumber) {
      const row = get(SQL.getRunByProjectNumber, [projectId, runNumber]);
      return row ? toRun(row) : null;
    },
    async getStages(runId) {
      return all(SQL.getStages, [runId]).map(toStage);
    },
    async latestRunId() {
      const row = get(SQL.latestRunId);
      return row ? String(row.id) : null;
    },
    async addProject(p) {
      exec(SQL.addProject, [p.id, p.workspaceId, p.slug, p.name, p.repo, p.branch ?? null, p.file, p.setup ?? null, p.schedule ?? null, p.archived ? 1 : 0, p.createdAt, p.requiredLabels.length > 0 ? JSON.stringify(p.requiredLabels) : null, p.requiredCapabilities.length > 0 ? JSON.stringify(p.requiredCapabilities) : null, p.priority, p.maxConcurrency, p.preferredLabels.length > 0 ? JSON.stringify(p.preferredLabels) : null]);
    },
    async updateProject(id, p) {
      return exec(SQL.updateProject, [p.name, p.repo, p.branch, p.file, p.setup, p.schedule, p.requiredLabels.length > 0 ? JSON.stringify(p.requiredLabels) : null, p.requiredCapabilities.length > 0 ? JSON.stringify(p.requiredCapabilities) : null, p.priority, p.maxConcurrency, p.preferredLabels.length > 0 ? JSON.stringify(p.preferredLabels) : null, id]) > 0;
    },
    async setProjectArchived(id, archived) {
      return exec(SQL.setProjectArchived, [archived ? 1 : 0, id]) > 0;
    },
    async deleteProject(id) {
      exec(SQL.deleteProjectCredentials, [id]);
      return exec(SQL.deleteProject, [id]) > 0;
    },
    async listProjects() {
      return all(SQL.listProjects).map((r) => toProject(r as Record<string, unknown>));
    },
    async listWorkspaceProjects(workspaceId, opts = {}) {
      const where = ["workspace_id = ?"];
      const args: Array<string | number> = [workspaceId];
      if (opts.archived !== undefined) { where.push("archived = ?"); args.push(opts.archived ? 1 : 0); }
      if (opts.query !== undefined && opts.query.trim() !== "") { const like = `%${opts.query.trim()}%`; where.push("(name LIKE ? OR repo LIKE ?)"); args.push(like, like); }
      args.push(opts.limit ?? 50, opts.offset ?? 0);
      return db.prepare(`SELECT * FROM projects WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...args).map((r) => toProject(r as Record<string, unknown>));
    },
    async getProject(id) {
      const row = get(SQL.getProject, [id]);
      return row ? toProject(row as Record<string, unknown>) : null;
    },
    async getProjectBySlug(workspaceId, slug) {
      const row = get(SQL.getProjectBySlug, [workspaceId, slug]);
      return row ? toProject(row as Record<string, unknown>) : null;
    },
    async addProjectConfigVersion(v) {
      exec(SQL.addProjectConfigVersion, [v.projectId, v.workspaceId, v.at, v.actor, JSON.stringify(v.config)]);
    },
    async listProjectConfigVersions(projectId, opts = {}) {
      const where = ["project_id = ?"];
      const args: Array<string | number> = [projectId];
      if (opts.before !== undefined) { where.push("seq < ?"); args.push(opts.before); }
      args.push(opts.limit ?? 100);
      return db.prepare(`SELECT * FROM project_config_versions WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`).all(...args).map((r) => toProjectConfigVersion(r as Record<string, unknown>));
    },
    async getProjectConfigVersion(seq) {
      const row = get(SQL.getProjectConfigVersion, [seq]);
      return row ? toProjectConfigVersion(row as Record<string, unknown>) : null;
    },
    async insertNotificationEvent(e) {
      return exec(SQL.insertNotificationEvent, [e.id, e.workspaceId, e.projectId, e.eventType, e.category, e.severity, e.kind, e.sourceType, e.sourceId, e.actorId, e.occurredAt, e.dedupeKey, JSON.stringify(e.payload)]) > 0;
    },
    async listUnprocessedNotificationEvents(limit) {
      return all(SQL.listUnprocessedNotificationEvents, [limit]).map((r) => toNotificationEvent(r as Record<string, unknown>));
    },
    async markNotificationEventProcessed(id, p) {
      if (p.error !== undefined) exec(SQL.markNotificationEventFailed, [p.error, id]);
      else exec(SQL.markNotificationEventProcessed, [p.at, id]);
    },
    async insertNotifications(rows) {
      const stmt = db.prepare(
        `INSERT INTO notifications (id, event_id, user_id, workspace_id, project_id, title_key, body_key, render_data_json, severity, kind, action_type, action_target, created_at, read_at, resolved_at, archived_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
         ON CONFLICT(event_id, user_id) DO NOTHING`,
      );
      for (const n of rows) {
        stmt.run(n.id, n.eventId, n.userId, n.workspaceId, n.projectId, n.titleKey, n.bodyKey, JSON.stringify(n.renderData), n.severity, n.kind, n.actionType, n.actionTarget, n.createdAt, n.expiresAt);
      }
    },
    async listNotifications(userId, opts = {}) {
      const where = ["user_id = ?"];
      const args: Array<string | number> = [userId];
      if (opts.cursor !== undefined) { where.push("(created_at < ? OR (created_at = ? AND id < ?))"); args.push(opts.cursor.createdAt, opts.cursor.createdAt, opts.cursor.id); }
      if (opts.unreadOnly === true) where.push("read_at IS NULL");
      if (opts.category !== undefined) { where.push("event_id IN (SELECT id FROM notification_events WHERE category = ?)"); args.push(opts.category); }
      if (opts.workspaceId !== undefined) { where.push("workspace_id = ?"); args.push(opts.workspaceId); }
      if (opts.includeArchived !== true) where.push("archived_at IS NULL");
      args.push(opts.limit ?? 50);
      return db
        .prepare(`SELECT * FROM notifications WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(...args)
        .map((r) => toNotification(r as Record<string, unknown>));
    },
    async countUnreadNotifications(userId) {
      return num((get(SQL.countUnreadNotifications, [userId]) as Record<string, unknown>).c);
    },
    async getNotification(id) {
      const row = get(SQL.getNotification, [id]);
      return row ? toNotification(row as Record<string, unknown>) : null;
    },
    async updateNotification(userId, id, patch) {
      const sets: string[] = [];
      const args: Array<string | number | null> = [];
      if (patch.readAt !== undefined) { sets.push("read_at = ?"); args.push(patch.readAt); }
      if (patch.resolvedAt !== undefined) { sets.push("resolved_at = ?"); args.push(patch.resolvedAt); }
      if (patch.archivedAt !== undefined) { sets.push("archived_at = ?"); args.push(patch.archivedAt); }
      if (sets.length === 0) return false;
      args.push(id, userId);
      return num(db.prepare(`UPDATE notifications SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`).run(...args).changes) > 0;
    },
    async markNotificationsRead(userId, at, ids) {
      if (ids !== undefined) {
        if (ids.length === 0) return 0;
        const marks = ids.map(() => "?").join(", ");
        return num(db.prepare(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (${marks})`).run(at, userId, ...ids).changes);
      }
      return exec(SQL.markNotificationsReadAll, [at, userId]);
    },
    async listNotificationPreferences(userId, workspaceId) {
      if (workspaceId !== undefined) {
        return all(SQL.listNotificationPreferencesByUserWorkspace, [userId, workspaceId]).map((r) => toNotificationPreference(r as Record<string, unknown>));
      }
      return all(SQL.listNotificationPreferencesByUser, [userId]).map((r) => toNotificationPreference(r as Record<string, unknown>));
    },
    async replaceNotificationPreferences(userId, workspaceId, rows) {
      tx(() => {
        if (workspaceId !== undefined) exec(SQL.deleteNotificationPreferencesByUserWorkspace, [userId, workspaceId]);
        else exec(SQL.deleteUserNotificationPreferences, [userId]);
        for (const p of rows) exec(SQL.insertNotificationPreference, [p.userId, p.workspaceId, p.category, p.eventType, p.inAppMode, p.emailMode, p.updatedAt]);
      });
    },
    async insertNotificationSubscription(s) {
      return exec(SQL.insertNotificationSubscription, [s.id, s.userId, s.workspaceId, s.resourceType, s.resourceId, JSON.stringify(s.eventFilter), s.createdAt]) > 0;
    },
    async listNotificationSubscriptions(opts) {
      const where: string[] = [];
      const args: string[] = [];
      if (opts.userId !== undefined) { where.push("user_id = ?"); args.push(opts.userId); }
      if (opts.resourceType !== undefined) { where.push("resource_type = ?"); args.push(opts.resourceType); }
      if (opts.resourceId !== undefined) { where.push("resource_id = ?"); args.push(opts.resourceId); }
      const sql = `SELECT * FROM notification_subscriptions${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC`;
      return db.prepare(sql).all(...args).map((r) => toNotificationSubscription(r as Record<string, unknown>));
    },
    async deleteNotificationSubscription(userId, id) {
      return exec(SQL.deleteNotificationSubscription, [id, userId]) > 0;
    },
    async pruneNotifications(now, retentionMs) {
      exec(SQL.pruneNotificationsExpired, [now, now - retentionMs]);
      exec(SQL.pruneNotificationEvents, [now - retentionMs]);
      exec(SQL.pruneNotificationDeliveries, [now - retentionMs]);
    },
    async insertNotificationDeliveries(rows) {
      const stmt = db.prepare(SQL.insertNotificationDelivery);
      let inserted = 0;
      for (const d of rows) inserted += num(stmt.run(d.id, d.notificationId, d.channel, d.destinationRef, d.state, d.idempotencyKey, d.scheduledAt).changes);
      return inserted;
    },
    async claimDueNotificationDeliveries(claimedBy, now, leaseMs, limit) {
      return db
        .prepare(
          `UPDATE notification_deliveries
           SET state = 'claimed', claimed_at = ?, claimed_by = ?, lease_expires_at = ?
           WHERE id IN (
             SELECT id FROM notification_deliveries
             WHERE (state IN ('pending', 'retry_wait') AND scheduled_at <= ?)
                OR (state = 'claimed' AND lease_expires_at < ?)
             ORDER BY scheduled_at ASC LIMIT ?
           )
           RETURNING *`,
        )
        .all(now, claimedBy, now + leaseMs, now, now, limit)
        .map((r) => toNotificationDelivery(r as Record<string, unknown>));
    },
    async completeNotificationDelivery(id, p) {
      exec(SQL.completeNotificationDelivery, [p.at, p.at, p.providerMessageId ?? null, id]);
    },
    async failNotificationDelivery(id, p) {
      if (p.retryAt !== undefined) exec(SQL.failNotificationDeliveryRetry, [p.retryAt, p.at, p.errorCode, p.error, id]);
      else exec(SQL.failNotificationDeliveryPermanent, [p.at, p.errorCode, p.error, id]);
    },
    async countNotificationDeliveriesByState() {
      const out: Record<string, number> = {};
      for (const r of all(SQL.countNotificationDeliveriesByState)) {
        const row = r as Record<string, unknown>;
        out[String(row.state)] = num(row.c);
      }
      return out;
    },
    async addWorkspace(w) {
      exec(SQL.addWorkspace, [w.id, w.slug, w.name, w.createdAt]);
    },
    async updateWorkspace(id, p) {
      return exec(SQL.updateWorkspace, [p.name, p.maxConcurrency, p.retentionDays, p.allowedLabels !== null && p.allowedLabels.length > 0 ? JSON.stringify(p.allowedLabels) : null, p.artifactQuotaBytes, id]) > 0;
    },
    async setWorkspaceArchived(id, archived) {
      return exec(SQL.setWorkspaceArchived, [archived ? 1 : 0, id]) > 0;
    },
    async listWorkspaces() {
      return all(SQL.listWorkspaces).map((r) => toWorkspace(r as Record<string, unknown>));
    },
    async getWorkspace(id) {
      const row = get(SQL.getWorkspace, [id]);
      return row ? toWorkspace(row as Record<string, unknown>) : null;
    },
    async getWorkspaceBySlug(slug) {
      const row = get(SQL.getWorkspaceBySlug, [slug]);
      return row ? toWorkspace(row as Record<string, unknown>) : null;
    },
    async listWorkspacesForUser(userId) {
      return all(SQL.listWorkspacesForUser, [userId]).map((r) => toWorkspace(r as Record<string, unknown>));
    },
    async setWorkspaceMember(m) {
      exec(SQL.setWorkspaceMember, [m.workspaceId, m.userId, m.role, m.createdAt, m.managed ? 1 : 0]);
    },
    async removeWorkspaceMember(workspaceId, userId) {
      return exec(SQL.removeWorkspaceMember, [workspaceId, userId]) > 0;
    },
    async listWorkspaceMembers(workspaceId) {
      return all(SQL.listWorkspaceMembers, [workspaceId]).map((r) => toWorkspaceMember(r as Record<string, unknown>));
    },
    async getWorkspaceMember(workspaceId, userId) {
      const row = get(SQL.getWorkspaceMember, [workspaceId, userId]);
      return row ? toWorkspaceMember(row as Record<string, unknown>) : null;
    },
    async upsertExternalIdentity(i) {
      exec(SQL.clearExternalIdentityForUser, [i.configId, i.userId]);
      exec(SQL.upsertExternalIdentity, [i.configId, i.provider, i.providerUserId, i.userId, i.login, i.verifiedAt]);
    },
    async findUserByExternalIdentity(configId, providerUserId) {
      const row = get(SQL.findUserByExternalIdentity, [configId, providerUserId]);
      return row ? toExternalIdentity(row as Record<string, unknown>) : null;
    },
    async listExternalIdentitiesForUser(userId) {
      return all(SQL.listExternalIdentitiesForUser, [userId]).map((r) => toExternalIdentity(r as Record<string, unknown>));
    },
    async deleteExternalIdentity(userId, configId) {
      return exec(SQL.deleteExternalIdentity, [userId, configId]) > 0;
    },
    async workspaceUsage(workspaceId) {
      const runsByStatus: Record<string, number> = {};
      for (const r of all(SQL.workspaceRunsByStatus, [workspaceId])) {
        const rec = r as Record<string, unknown>;
        runsByStatus[String(rec.status)] = num(rec.n);
      }
      const bytes = get(SQL.workspaceArtifactBytes, [workspaceId]);
      return { runsByStatus, artifactBytes: num((bytes as Record<string, unknown>).b) };
    },
    async workspaceSummaries(workspaceIds, failedSinceMs) {
      const out = new Map<string, { projectCount: number; lastActivityAt: number | null; activeCount: number; failedCount: number }>();
      if (workspaceIds.length === 0) return out;
      for (const id of workspaceIds) out.set(id, { projectCount: 0, lastActivityAt: null, activeCount: 0, failedCount: 0 });
      const marks = workspaceIds.map(() => "?").join(", ");
      for (const r of db.prepare(`SELECT workspace_id, COUNT(*) AS n FROM projects WHERE workspace_id IN (${marks}) AND archived = 0 GROUP BY workspace_id`).all(...workspaceIds)) {
        const rec = r as Record<string, unknown>;
        const e = out.get(String(rec.workspace_id));
        if (e) e.projectCount = num(rec.n);
      }
      for (const r of db.prepare(`SELECT workspace_id, MAX(started_at) AS last, SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN status = 'failed' AND started_at >= ? THEN 1 ELSE 0 END) AS failed FROM runs WHERE workspace_id IN (${marks}) GROUP BY workspace_id`).all(failedSinceMs, ...workspaceIds)) {
        const rec = r as Record<string, unknown>;
        const e = out.get(String(rec.workspace_id));
        if (e) { e.lastActivityAt = rec.last == null ? null : num(rec.last); e.activeCount = num(rec.active); e.failedCount = num(rec.failed); }
      }
      return out;
    },
    async listProjectRuns(projectId, limit = 50) {
      return all(SQL.listProjectRuns, [projectId, limit]).map(toRun);
    },
    async listRunsByWorker(workerId, limit = 50) {
      return all(SQL.listRunsByWorker, [workerId, limit]).map(toRun);
    },
    async searchRuns(q, limit = 20) {
      // Escape LIKE wildcards in user input so `%`/`_` match literally.
      const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
      return db
        .prepare(
          "SELECT * FROM runs WHERE id LIKE ? ESCAPE '\\' OR pipeline LIKE ? ESCAPE '\\' OR git_branch LIKE ? ESCAPE '\\' ORDER BY started_at DESC LIMIT ?",
        )
        .all(like, like, like, limit)
        .map((r) => toRun(r as Record<string, unknown>));
    },
    async searchRunsForWorkspaces(q, workspaceIds, limit = 20) {
      if (workspaceIds.length === 0) return [];
      const marks = workspaceIds.map(() => "?").join(", ");
      const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
      return db.prepare(`SELECT * FROM runs WHERE workspace_id IN (${marks}) AND (id LIKE ? ESCAPE '\\' OR pipeline LIKE ? ESCAPE '\\' OR git_branch LIKE ? ESCAPE '\\') ORDER BY started_at DESC LIMIT ?`).all(...workspaceIds, like, like, like, limit).map((r) => toRun(r as Record<string, unknown>));
    },
    async summarizeRuns(sinceMs) {
      const agg = get(SQL.summarizeRunsAgg, [sinceMs])!;
      // p95: order decided-run durations and pick the value at the 95th-percentile
      // index (computed in a correlated subquery over the same window).
      const p95 = db
        .prepare(
          `SELECT duration_ms AS d FROM runs
           WHERE started_at >= ? AND status IN ('success', 'failed') AND duration_ms IS NOT NULL
           ORDER BY duration_ms
           LIMIT 1 OFFSET (
             SELECT MAX(0, CAST(0.95 * (COUNT(*) - 1) AS INTEGER))
             FROM runs WHERE started_at >= ? AND status IN ('success', 'failed') AND duration_ms IS NOT NULL
           )`,
        )
        .get(sinceMs, sinceMs) as Record<string, unknown> | undefined;
      return {
        total: num(agg.total ?? 0),
        success: num(agg.success ?? 0),
        failed: num(agg.failed ?? 0),
        avgDurationMs: agg.avg_dur == null ? null : Math.round(num(agg.avg_dur)),
        p95DurationMs: p95?.d == null ? null : num(p95.d),
      };
    },
    async summarizeRunsForWorkspaces(sinceMs, workspaceIds) {
      if (workspaceIds.length === 0) return { total: 0, success: 0, failed: 0, avgDurationMs: null, p95DurationMs: null };
      const marks = workspaceIds.map(() => "?").join(", ");
      const agg = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, AVG(CASE WHEN status IN ('success', 'failed') AND duration_ms IS NOT NULL THEN duration_ms END) AS avg_dur FROM runs WHERE started_at >= ? AND workspace_id IN (${marks})`).get(sinceMs, ...workspaceIds) as Record<string, unknown>;
      const durations = db.prepare(`SELECT duration_ms AS d FROM runs WHERE started_at >= ? AND workspace_id IN (${marks}) AND status IN ('success', 'failed') AND duration_ms IS NOT NULL ORDER BY duration_ms`).all(sinceMs, ...workspaceIds) as Array<Record<string, unknown>>;
      const p95 = durations.length === 0 ? null : num(durations[Math.floor(0.95 * (durations.length - 1))]?.d);
      return { total: num(agg.total ?? 0), success: num(agg.success ?? 0), failed: num(agg.failed ?? 0), avgDurationMs: agg.avg_dur == null ? null : Math.round(num(agg.avg_dur)), p95DurationMs: p95 };
    },
    async summarizeRunsDaily(sinceMs) {
      return (db.prepare(SQL.summarizeRunsDaily).all(sinceMs) as Array<Record<string, unknown>>).map((r) => ({ dayStartMs: num(r.day) * 86_400_000, total: num(r.total), success: num(r.success ?? 0), failed: num(r.failed ?? 0) }));
    },
    async summarizeRunsDailyForWorkspaces(sinceMs, workspaceIds) {
      if (workspaceIds.length === 0) return [];
      const marks = workspaceIds.map(() => "?").join(", ");
      return (db.prepare(`SELECT (started_at / 86400000) AS day, COUNT(*) AS total, SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM runs WHERE started_at >= ? AND workspace_id IN (${marks}) GROUP BY day ORDER BY day`).all(sinceMs, ...workspaceIds) as Array<Record<string, unknown>>).map((r) => ({ dayStartMs: num(r.day) * 86_400_000, total: num(r.total), success: num(r.success ?? 0), failed: num(r.failed ?? 0) }));
    },
    async gcInventory() {
      return all(SQL.gcInventory)
        .map((row) => {
          return {
            id: String(row.id),
            projectId: row.project_id === null ? null : String(row.project_id),
            workspaceId: row.workspace_id === null || row.workspace_id === undefined ? null : String(row.workspace_id),
            status: String(row.status),
            startedAt: num(row.started_at),
            finishedAt: row.finished_at === null ? null : num(row.finished_at),
            artifactBytes: num(row.bytes),
          };
        });
    },
    async pruneRun(id) {
      tx(() => {
        for (const sql of [
          "DELETE FROM artifacts WHERE run_id = ?",
          "DELETE FROM run_events WHERE run_id = ?",
          "DELETE FROM run_plans WHERE run_id = ?",
          "DELETE FROM stages WHERE run_id = ?",
          "DELETE FROM runs WHERE id = ?",
        ]) {
          db.prepare(sql).run(id);
        }
      });
    },
    async addUser(u) {
      exec(SQL.addUser, [
        u.id,
        u.name,
        u.tokenHash,
        u.passwordHash ?? null,
        u.forcePasswordChange === true ? 1 : 0,
        u.role,
        u.createdAt,
        u.kind ?? "human",
        u.email ?? null,
        u.locale ?? null,
        u.workspaceScope ?? null,
      ]);
    },
    async getUserByEmail(email) {
      const row = get(SQL.getUserByEmail, [email]);
      return row ? toUser(row as Record<string, unknown>) : null;
    },
    async setUserName(id, name) {
      return exec(SQL.setUserName, [name, id]) > 0;
    },
    async setUserEmail(id, email) {
      return exec(SQL.setUserEmail, [email, id]) > 0;
    },
    async setUserEmailVerifiedAt(id, at) {
      return exec(SQL.setUserEmailVerifiedAt, [at, id]) > 0;
    },
    async setUserDigestSettings(id, timezone, digestHour) {
      return exec(SQL.setUserDigestSettings, [timezone, digestHour, id]) > 0;
    },
    async insertNotificationDigestItems(items) {
      const stmt = db.prepare(SQL.insertNotificationDigestItem);
      for (const i of items) stmt.run(i.digestKey, i.notificationId, i.addedAt);
    },
    async listDueDigestKeys(now, limit) {
      // The window-close epoch is parsed from the key suffix.
      return db
        .prepare(
          `SELECT DISTINCT digest_key FROM notification_digest_items d
           WHERE CAST(substr(digest_key, instr(digest_key, ':') + 1) AS INTEGER) <= ?
             AND NOT EXISTS (SELECT 1 FROM notification_deliveries nd WHERE nd.idempotency_key = d.digest_key)
           LIMIT ?`,
        )
        .all(now, limit)
        .map((r) => String((r as Record<string, unknown>).digest_key));
    },
    async listNotificationDigestItems(digestKey) {
      return all(SQL.listNotificationDigestItems, [digestKey]).map((r) => ({
        notificationId: String((r as Record<string, unknown>).notification_id),
        addedAt: num((r as Record<string, unknown>).added_at),
      }));
    },
    async deleteNotificationDigestItems(digestKey) {
      return exec(SQL.deleteNotificationDigestItems, [digestKey]);
    },
    async countPendingDigestGroups(now) {
      return num(
        (db
          .prepare(
            `SELECT COUNT(DISTINCT digest_key) AS c FROM notification_digest_items d
             WHERE CAST(substr(digest_key, instr(digest_key, ':') + 1) AS INTEGER) <= ?
               AND NOT EXISTS (SELECT 1 FROM notification_deliveries nd WHERE nd.idempotency_key = d.digest_key)`,
          )
          .get(now) as Record<string, unknown>).c,
      );
    },
    async countUnprocessedNotificationEvents() {
      const row = get(SQL.countUnprocessedNotificationEvents) as Record<string, unknown>;
      return { count: num(row.c), oldestOccurredAt: row.oldest == null ? null : num(row.oldest) };
    },
    async listNotificationDeliveriesAdmin(filter) {
      const where: string[] = [];
      const args: Array<string | number> = [];
      if (filter.state !== undefined) { where.push("state = ?"); args.push(filter.state); }
      args.push(filter.limit);
      return db
        .prepare(`SELECT * FROM notification_deliveries${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY scheduled_at DESC LIMIT ?`)
        .all(...args)
        .map((r) => toNotificationDelivery(r as Record<string, unknown>));
    },
    async resetNotificationDelivery(id, at) {
      return exec(SQL.resetNotificationDelivery, [at, id]) > 0;
    },
    async getNotificationEvent(id) {
      const row = get(SQL.getNotificationEvent, [id]);
      return row ? toNotificationEvent(row as Record<string, unknown>) : null;
    },
    async listNotificationChannels(workspaceId) {
      return all(SQL.listNotificationChannels, [workspaceId]).map((r) => toNotificationChannel(r as Record<string, unknown>));
    },
    async listEnabledNotificationChannels() {
      return all(SQL.listEnabledNotificationChannels).map((r) => toNotificationChannel(r as Record<string, unknown>));
    },
    async getNotificationChannel(id) {
      const row = get(SQL.getNotificationChannel, [id]);
      return row ? toNotificationChannel(row as Record<string, unknown>) : null;
    },
    async insertNotificationChannel(c) {
      exec(SQL.insertNotificationChannel, [c.id, c.workspaceId, c.name, c.format, c.urlEnc, JSON.stringify(c.events), c.enabled ? 1 : 0, c.createdAt]);
    },
    async updateNotificationChannel(id, patch) {
      const sets: string[] = [];
      const args: Array<string | number> = [];
      if (patch.name !== undefined) { sets.push("name = ?"); args.push(patch.name); }
      if (patch.format !== undefined) { sets.push("format = ?"); args.push(patch.format); }
      if (patch.urlEnc !== undefined) { sets.push("url_enc = ?"); args.push(patch.urlEnc); }
      if (patch.events !== undefined) { sets.push("events_json = ?"); args.push(JSON.stringify(patch.events)); }
      if (patch.enabled !== undefined) { sets.push("enabled = ?"); args.push(patch.enabled ? 1 : 0); }
      if (sets.length === 0) return false;
      args.push(id);
      return num(db.prepare(`UPDATE notification_channels SET ${sets.join(", ")} WHERE id = ?`).run(...args).changes) > 0;
    },
    async deleteNotificationChannel(id) {
      return exec(SQL.deleteNotificationChannel, [id]) > 0;
    },
    async recordNotificationChannelOutcome(id, o) {
      if (o.error === null) exec(SQL.recordNotificationChannelOk, [o.at, id]);
      else exec(SQL.recordNotificationChannelErr, [o.error.slice(0, 300), id]);
    },
    async setUserLocale(id, locale) {
      return exec(SQL.setUserLocale, [locale, id]) > 0;
    },
    async getUserByTokenHash(tokenHash) {
      const row = get(SQL.getUserByTokenHash, [tokenHash]);
      return row ? toUser(row as Record<string, unknown>) : null;
    },
    async getUserByName(name) {
      const row = get(SQL.getUserByName, [name]);
      return row ? toUser(row as Record<string, unknown>) : null;
    },
    async getUserBySessionTokenHash(tokenHash, now) {
      const row = get(SQL.getUserBySessionTokenHash, [tokenHash, now]);
      return row ? toUser(row as Record<string, unknown>) : null;
    },
    async getUser(id) {
      const row = get(SQL.getUser, [id]);
      return row ? toUser(row as Record<string, unknown>) : null;
    },
    async listUsers() {
      return all(SQL.listUsers).map((r) => toUser(r as Record<string, unknown>));
    },
    async setUserRole(id, role) {
      return exec(SQL.setUserRole, [role, id]) > 0;
    },
    async setUserTokenHash(id, tokenHash) {
      return exec(SQL.setUserTokenHash, [tokenHash, id]) > 0;
    },
    async setUserPassword(id, passwordHash, forcePasswordChange) {
      return exec(SQL.setUserPassword, [passwordHash, forcePasswordChange ? 1 : 0, id]) > 0;
    },
    async addSession(s) {
      exec(SQL.addSession, [
        s.id,
        s.userId,
        s.tokenHash,
        s.createdAt,
        s.expiresAt,
        s.authMethod ?? "password",
        s.authenticatedAt ?? s.createdAt,
        s.mfaVerifiedAt ?? null,
        s.mfaEnrollmentRequired ? 1 : 0,
      ]);
    },
    async deleteSession(id) {
      return exec(SQL.deleteSession, [id]) > 0;
    },
    async deleteSessionByTokenHash(tokenHash) {
      return exec(SQL.deleteSessionByTokenHash, [tokenHash]) > 0;
    },
    async deleteUserSessions(userId) {
      return exec(SQL.deleteUserSessions, [userId]);
    },
    async deleteExpiredSessions(now) {
      return exec(SQL.deleteExpiredSessions, [now]);
    },
    // --- MFA ---
    async getMfaMethod(userId) {
      const row = get(SQL.getMfaMethod, [userId]);
      return row ? toMfaMethod(row as Record<string, unknown>) : null;
    },
    async createMfaMethod(m) {
      exec(SQL.createMfaMethod, [m.id, m.userId, m.kind, m.state, m.secretEnc, m.createdAt, m.verifiedAt, m.pendingExpiresAt, m.lastUsedCounter]);
    },
    async activateMfaMethod(id, verifiedAt) {
      return exec(SQL.activateMfaMethod, [verifiedAt, id]) > 0;
    },
    async advanceTotpCounter(id, counter) {
      return exec(SQL.advanceTotpCounter, [counter, id, counter]) > 0;
    },
    async deleteMfaMethods(userId) {
      return exec(SQL.deleteMfaMethods, [userId]);
    },
    async deleteExpiredPendingMethods(now) {
      return exec(SQL.deleteExpiredPendingMethods, [now]);
    },
    async listActiveMfaSecrets() {
      return all(SQL.listActiveMfaSecrets).map((r) => ({ id: String((r as Record<string, unknown>).id), secretEnc: String((r as Record<string, unknown>).secret_enc) }));
    },
    async setMfaSecret(id, secretEnc) {
      return exec(SQL.setMfaSecret, [secretEnc, id]) > 0;
    },
    async addRecoveryCodes(userId, codeHashes, createdAt) {
      const stmt = db.prepare(SQL.insertRecoveryCode);
      tx(() => {
        for (const hash of codeHashes) stmt.run(`rc-${randomUUID()}`, userId, hash, createdAt);
      });
    },
    async deleteRecoveryCodes(userId) {
      return exec(SQL.deleteRecoveryCodes, [userId]);
    },
    async consumeRecoveryCode(userId, codeHash, usedAt) {
      return exec(SQL.consumeRecoveryCode, [usedAt, userId, codeHash]) > 0;
    },
    async countUnusedRecoveryCodes(userId) {
      return num((get(SQL.countUnusedRecoveryCodes, [userId]) as Record<string, unknown>).n);
    },
    async createLoginChallenge(c) {
      tx(() => {
        exec(SQL.deleteUserChallengesOfKind, [c.userId, c.kind]);
        exec(SQL.insertChallenge, [c.id, c.userId, c.tokenHash, c.kind, c.createdAt, c.expiresAt, c.failedAttempts]);
      });
    },
    async getLoginChallenge(tokenHash, now) {
      const row = get(SQL.getLoginChallenge, [tokenHash, now]);
      return row ? toChallenge(row as Record<string, unknown>) : null;
    },
    async getUserChallenge(userId, kind, now) {
      const row = get(SQL.getUserChallenge, [userId, kind, now]);
      return row ? toChallenge(row as Record<string, unknown>) : null;
    },
    async bumpChallengeAttempts(id) {
      return num((get(SQL.bumpChallengeAttempts, [id]) as Record<string, unknown> | undefined)?.failed_attempts ?? -1);
    },
    async deleteChallenge(id) {
      return exec(SQL.deleteChallenge, [id]) > 0;
    },
    async deleteUserChallenges(userId) {
      return exec(SQL.deleteUserChallenges, [userId]);
    },
    async deleteExpiredChallenges(now) {
      return exec(SQL.deleteExpiredChallenges, [now]);
    },
    async getSessionByTokenHash(tokenHash, now) {
      const row = get(SQL.getSessionByTokenHash, [tokenHash, now]);
      return row ? toSession(row as Record<string, unknown>) : null;
    },
    async refreshSessionAssurance(id, authMethod, mfaVerifiedAt, newTokenHash) {
      return exec(SQL.refreshSessionAssurance, [authMethod, mfaVerifiedAt, newTokenHash, id]) > 0;
    },
    async clearSessionEnrollmentRequired(id) {
      return exec(SQL.clearSessionEnrollmentRequired, [id]) > 0;
    },
    async deleteUser(id) {
      // SQLite has FKs off (WAL), so cascade child rows explicitly to match the
      // Postgres store's ON DELETE CASCADE (sessions/MFA state).
      return tx(() => {
        exec(SQL.deleteUserSessions, [id]);
        exec(SQL.deleteMfaMethods, [id]);
        exec(SQL.deleteRecoveryCodes, [id]);
        exec(SQL.deleteUserChallenges, [id]);
        // Privacy purge: notification state is personal data.
        exec(SQL.deleteUserNotificationDeliveries, [id]);
        exec(SQL.deleteUserNotificationDeliveriesByKey, [id]);
        exec(SQL.deleteUserDigestItems, [id]);
        exec(SQL.deleteUserNotifications, [id]);
        exec(SQL.deleteUserNotificationPreferences, [id]);
        exec(SQL.deleteUserNotificationSubscriptions, [id]);
        return exec(SQL.deleteUserRow, [id]) > 0;
      });
    },
    async countUsers() {
      return num((get(SQL.countUsers) as Record<string, unknown>).n);
    },
    async createCredential(c) {
      exec(SQL.createCredential, [
        c.id,
        c.name,
        c.type,
        c.scopeKind,
        c.scopeRef ?? null,
        c.provider ?? "builtin",
        c.valueEnc ?? null,
        c.providerRef ?? null,
        c.allowedWorkerLabels != null ? JSON.stringify(c.allowedWorkerLabels) : null,
        c.createdAt,
        c.createdAt,
      ]);
    },
    async updateCredentialValue(id, valueEnc, at) {
      return exec(SQL.updateCredentialValue, [valueEnc, at, at, id]) > 0;
    },
    async listCredentials(scope) {
      const list = scope
        ? all(SQL.listCredentialsScoped, [scope.scopeKind, scope.scopeRef ?? null])
        : all(SQL.listCredentialsAll);
      return list.map((r) => toCredential(r as Record<string, unknown>));
    },
    async getCredential(id) {
      const row = get(SQL.getCredential, [id]);
      return row ? toCredential(row as Record<string, unknown>) : null;
    },
    async getCredentialByName(scopeKind, scopeRef, name) {
      const row = get(SQL.getCredentialByName, [scopeKind, scopeRef, name]);
      return row ? toCredential(row as Record<string, unknown>) : null;
    },
    async setCredentialWorkerLabels(id, labels, at) {
      return exec(SQL.setCredentialWorkerLabels, [labels != null && labels.length > 0 ? JSON.stringify(labels) : null, at, id]) > 0;
    },
    async reencryptCredentialValue(id, valueEnc) {
      exec(SQL.reencryptCredentialValue, [valueEnc, id]);
    },
    async deleteCredential(id) {
      return exec(SQL.deleteCredential, [id]) > 0;
    },
    async touchCredentialUse(id, at) {
      exec(SQL.touchCredentialUse, [at, id]);
    },
    // ── Source-control provider integrations ──
    async createProviderInstallation(i) {
      exec(SQL.createProviderInstallation, [i.id, i.workspaceId, i.provider, i.configId ?? i.provider, i.providerInstallationId, i.accountId, i.accountLogin, i.accountType, i.baseUrl ?? null, i.state, JSON.stringify(i.permissions ?? {}), i.repositorySelection, i.credentialId ?? null, i.webhookSecretCredentialId ?? null, i.createdBy ?? null, i.createdAt, i.createdAt, i.autoScanEnabled ? 1 : 0, i.pipelinePath ?? null, i.branchFilter ?? null, i.discoverPullRequests ? 1 : 0, i.syncMembers ? 1 : 0, i.avatarUrl ?? null]);
    },
    async updateProviderInstallation(id, p) {
      return exec(SQL.updateProviderInstallation, [p.accountLogin, p.accountType, p.state, JSON.stringify(p.permissions ?? {}), p.repositorySelection, p.avatarUrl, p.updatedAt, id]) > 0;
    },
    async setProviderInstallationState(id, state, updatedAt) {
      return exec(SQL.setProviderInstallationState, [state, updatedAt, id]) > 0;
    },
    async touchProviderInstallationSync(id, at) {
      exec(SQL.touchProviderInstallationSync, [at, at, id]);
    },
    async setProviderInstallationScan(id, p) {
      // The two onboarding toggles are optional — pass NULL so COALESCE keeps the
      // stored value when a caller only updates the branch-scan config.
      const dpr = p.discoverPullRequests === undefined ? null : p.discoverPullRequests ? 1 : 0;
      const sm = p.syncMembers === undefined ? null : p.syncMembers ? 1 : 0;
      return exec(SQL.setProviderInstallationScan, [p.autoScanEnabled ? 1 : 0, p.pipelinePath ?? null, p.branchFilter ?? null, dpr, sm, p.updatedAt, id]) > 0;
    },
    async touchProviderInstallationScan(id, at) {
      exec(SQL.touchProviderInstallationScan, [at, at, id]);
    },
    async getProviderInstallation(id) {
      const row = get(SQL.getProviderInstallation, [id]);
      return row ? toProviderInstallation(row as Record<string, unknown>) : null;
    },
    async findInstallationByProviderInstallationId(configId, providerInstallationId) {
      const row = get(SQL.findInstallationByProviderInstallationId, [configId, providerInstallationId]);
      return row ? toProviderInstallation(row as Record<string, unknown>) : null;
    },
    async findInstallationByRepository(configId, providerRepositoryId) {
      const row = get(SQL.findInstallationByRepository, [configId, providerRepositoryId]);
      return row ? toProviderInstallation(row as Record<string, unknown>) : null;
    },
    async listProviderInstallations(opts = {}) {
      return all(SQL.listProviderInstallations, [opts.limit ?? 500]).map((r) => toProviderInstallation(r as Record<string, unknown>));
    },
    async listWorkspaceInstallations(workspaceId) {
      return all(SQL.listWorkspaceInstallations, [workspaceId]).map((r) => toProviderInstallation(r as Record<string, unknown>));
    },
    async deleteProviderInstallation(id) {
      return tx(() => {
        exec(SQL.deleteInstallationRepositories, [id]);
        return exec(SQL.deleteProviderInstallation, [id]) > 0;
      });
    },
    async countInstallationRepositories(installationId) {
      const row = get(SQL.countInstallationRepositories, [installationId]);
      return num((row as Record<string, unknown>).n);
    },
    async syncProviderRepositories(installationId, repos, syncedAt) {
      tx(() => {
        const keep = new Set(repos.map((r) => r.providerRepositoryId));
        for (const existing of db.prepare("SELECT provider_repository_id FROM provider_repositories WHERE installation_id = ?").all(installationId)) {
          const prid = String((existing as Record<string, unknown>).provider_repository_id);
          if (!keep.has(prid)) db.prepare("DELETE FROM provider_repositories WHERE installation_id = ? AND provider_repository_id = ?").run(installationId, prid);
        }
        for (const r of repos) {
          exec(SQL.upsertProviderRepository, [r.id, installationId, r.providerRepositoryId, r.owner, r.name, r.fullName, r.cloneUrl, r.webUrl, r.defaultBranch ?? null, r.visibility ?? null, r.archived ? 1 : 0, JSON.stringify(r.metadata ?? {}), syncedAt]);
        }
      });
    },
    async listInstallationRepositories(installationId, opts = {}) {
      const where = ["installation_id = ?"];
      const args: Array<string | number> = [installationId];
      if (opts.query !== undefined && opts.query.trim() !== "") { const like = `%${opts.query.trim()}%`; where.push("(full_name LIKE ? OR name LIKE ?)"); args.push(like, like); }
      args.push(opts.limit ?? 50, opts.offset ?? 0);
      return db.prepare(`SELECT * FROM provider_repositories WHERE ${where.join(" AND ")} ORDER BY full_name ASC LIMIT ? OFFSET ?`).all(...args).map((r) => toProviderRepository(r as Record<string, unknown>));
    },
    async getProviderRepository(installationId, providerRepositoryId) {
      const row = get(SQL.getProviderRepository, [installationId, providerRepositoryId]);
      return row ? toProviderRepository(row as Record<string, unknown>) : null;
    },
    async createProjectRepositoryLink(l) {
      exec(SQL.createProjectRepositoryLink, [l.projectId, l.workspaceId, l.installationId, l.providerRepositoryId, l.defaultBranch ?? null, l.pipelinePath, l.triggers != null ? JSON.stringify(l.triggers) : null, l.branch ?? null, l.managed ? 1 : 0, l.lastScanSha ?? null, l.createdAt, l.createdAt]);
    },
    async getProjectRepositoryLink(projectId) {
      const row = get(SQL.getProjectRepositoryLink, [projectId]);
      return row ? toProjectRepositoryLink(row as Record<string, unknown>) : null;
    },
    async findLinkForRepository(installationId, providerRepositoryId) {
      // Prefer a repo-level (branch NULL) link so manual duplicate checks stay correct.
      const row = get(SQL.findLinkForRepository, [installationId, providerRepositoryId]);
      return row ? toProjectRepositoryLink(row as Record<string, unknown>) : null;
    },
    async findLinkForRepositoryBranch(installationId, providerRepositoryId, branch) {
      // Exact branch match first (multibranch), else the repo-level (branch NULL) link.
      const row = get(SQL.findLinkForRepositoryBranch, [installationId, providerRepositoryId, branch, branch]);
      return row ? toProjectRepositoryLink(row as Record<string, unknown>) : null;
    },
    async listLinksForInstallation(installationId) {
      return all(SQL.listLinksForInstallation, [installationId]).map((r) => toProjectRepositoryLink(r as Record<string, unknown>));
    },
    async setLinkScanSha(projectId, sha) {
      return exec(SQL.setLinkScanSha, [sha ?? null, projectId]) > 0;
    },
    async reassignRunsProject(fromProjectId, toProjectId) {
      return exec(SQL.reassignRunsProject, [toProjectId, fromProjectId]);
    },
    async listWorkspaceRepositoryLinks(workspaceId) {
      return all(SQL.listWorkspaceRepositoryLinks, [workspaceId]).map((r) => toProjectRepositoryLink(r as Record<string, unknown>));
    },
    async setProjectRepositoryLinkTriggers(projectId, triggers, at) {
      return exec(SQL.setProjectRepositoryLinkTriggers, [triggers != null ? JSON.stringify(triggers) : null, at, projectId]) > 0;
    },
    async deleteProjectRepositoryLink(projectId) {
      return exec(SQL.deleteProjectRepositoryLink, [projectId]) > 0;
    },
    async insertProviderDelivery(d) {
      exec(SQL.insertProviderDelivery, [d.id, d.installationId ?? null, d.provider, d.providerDeliveryId, d.eventType, d.signatureValid ? 1 : 0, d.status, d.receivedAt, d.event != null ? JSON.stringify(d.event) : null]);
    },
    async getProviderDeliveryByProviderId(provider, providerDeliveryId) {
      const row = get(SQL.getProviderDeliveryByProviderId, [provider, providerDeliveryId]);
      return row ? toProviderDelivery(row as Record<string, unknown>) : null;
    },
    async getProviderDelivery(id) {
      const row = get(SQL.getProviderDelivery, [id]);
      return row ? toProviderDelivery(row as Record<string, unknown>) : null;
    },
    async listWorkspaceDeliveries(workspaceId, opts = {}) {
      const where = ["i.workspace_id = ?"];
      const args: Array<string | number> = [workspaceId];
      if (opts.before !== undefined) { where.push("d.received_at < ?"); args.push(opts.before); }
      args.push(opts.limit ?? 50);
      return db
        .prepare(`SELECT d.* FROM provider_deliveries d JOIN provider_installations i ON d.installation_id = i.id WHERE ${where.join(" AND ")} ORDER BY d.received_at DESC LIMIT ?`)
        .all(...args)
        .map((r) => toProviderDelivery(r as Record<string, unknown>));
    },
    async listPendingDeliveries(opts) {
      // `received` deliveries older than the grace window (inline processing
      // likely missed), or `failed` under the attempt ceiling. Oldest first.
      return all(SQL.listPendingDeliveries, [opts.receivedBefore, opts.maxAttempts, opts.limit ?? 50]).map((r) => toProviderDelivery(r as Record<string, unknown>));
    },
    async updateProviderDeliveryStatus(id, p) {
      return exec(SQL.updateProviderDeliveryStatus, [p.status, p.processedAt ?? null, p.attemptCount, p.lastError ?? null, id]) > 0;
    },
    async consumeInstallStateNonce(nonce, expiresAt) {
      return exec(SQL.consumeInstallStateNonce, [nonce, expiresAt]) > 0;
    },
    async pruneInstallStateNonces(nowMs) {
      return exec(SQL.pruneInstallStateNonces, [nowMs]);
    },
    async upsertCommits(rows) {
      tx(() => {
        for (const r of rows) {
          exec(SQL.upsertCommit, [r.providerRepositoryId, r.sha, r.message, r.authorName ?? null, r.authorEmail ?? null, r.authoredAt ?? null, r.fetchedAt]);
        }
      });
    },
    async getCommitForRun(runId) {
      const row = get(SQL.getCommitForRun, [runId]);
      return row ? toCommit(row as Record<string, unknown>) : null;
    },
    async listRunShasMissingCommit(limit) {
      return all(SQL.listRunShasMissingCommit, [limit]).map((r) => {
        const row = r as Record<string, unknown>;
        return { providerRepositoryId: String(row.provider_repository_id), sha: String(row.sha) };
      });
    },
    async getProviderConfig(id) {
      const row = get(SQL.getProviderConfig, [id]);
      return row ? toSourceControlProviderConfig(row as Record<string, unknown>) : null;
    },
    async listProviderConfigs() {
      return all(SQL.listProviderConfigs).map((r) => toSourceControlProviderConfig(r as Record<string, unknown>));
    },
    async upsertProviderConfig(c) {
      exec(SQL.upsertProviderConfig, [c.id, c.provider, c.label ?? null, c.enabled ? 1 : 0, c.appId ?? null, c.appSlug ?? null, c.clientId ?? null, c.baseUrl ?? null, c.secretCredentialId ?? null, c.createdAt, c.updatedAt]);
    },
    async deleteProviderConfig(id) {
      return exec(SQL.deleteProviderConfig, [id]) > 0;
    },
    async registerWorker(w) {
      exec(SQL.registerWorker, [
        w.id,
        w.host,
        w.pid,
        w.concurrency,
        JSON.stringify(w.labels),
        JSON.stringify(w.capabilities),
        w.version,
        w.protocol,
        w.startedAt,
        w.lastSeen,
        w.identity ?? null,
        w.trusted ? 1 : 0,
        JSON.stringify(w.trustedLabels ?? []),
        w.proxyMode ?? null,
        w.proxyRevision ?? null,
      ]);
    },
    async heartbeatWorker(id, p) {
      exec(SQL.heartbeatWorker, [p.active, p.lastSeen, id]);
    },
    async listWorkers() {
      return all(SQL.listWorkers).map((r) => toWorker(r as Record<string, unknown>));
    },
    async setWorkerDraining(id, draining) {
      return exec(SQL.setWorkerDraining, [draining ? 1 : 0, id]) > 0;
    },
    async getWorkerDraining(id) {
      const row = get(SQL.getWorkerDraining, [id]);
      return row !== undefined && num((row as Record<string, unknown>).draining) === 1;
    },
    async removeWorker(id) {
      return exec(SQL.removeWorker, [id]) > 0;
    },
    async upsertWorkerIdentity(i) {
      exec(SQL.upsertWorkerIdentity, [i.name, i.tokenHash, JSON.stringify(i.trustedLabels), i.createdAt]);
    },
    async verifyWorkerIdentity(name, tokenHash, now) {
      const row = get(SQL.getWorkerIdentityForVerify, [name]) as Record<string, unknown> | undefined;
      // Fail closed: unknown name, revoked, or token mismatch all return null.
      if (row === undefined || num(row.revoked) === 1 || String(row.token_hash) !== tokenHash) return null;
      exec(SQL.touchWorkerIdentitySeen, [now, name]);
      return { name: String(row.name), trustedLabels: strArray(row.trusted_labels) };
    },
    async getWorkerIdentity(name) {
      const row = get(SQL.getWorkerIdentity, [name]) as Record<string, unknown> | undefined;
      return row === undefined ? null : toWorkerIdentity(row);
    },
    async listWorkerIdentities() {
      return all(SQL.listWorkerIdentities).map((r) => toWorkerIdentity(r as Record<string, unknown>));
    },
    async setWorkerIdentityTrustedLabels(name, labels) {
      return exec(SQL.setWorkerIdentityTrustedLabels, [JSON.stringify(labels), name]) > 0;
    },
    async rotateWorkerIdentityToken(name, tokenHash) {
      return exec(SQL.rotateWorkerIdentityToken, [tokenHash, name]) > 0;
    },
    async setWorkerIdentityRevoked(name, revoked) {
      return exec(SQL.setWorkerIdentityRevoked, [revoked ? 1 : 0, name]) > 0;
    },
    async deleteWorkerIdentity(name) {
      return exec(SQL.deleteWorkerIdentity, [name]) > 0;
    },
    async getMeta(key) {
      const row = get(SQL.getMeta, [key]);
      return row === undefined ? null : String((row as Record<string, unknown>).value);
    },
    async setMeta(key, value) {
      exec(SQL.setMeta, [key, value]);
    },
    async deleteMeta(key) {
      exec(SQL.deleteMeta, [key]);
    },
    async getOutboundProxy() {
      const row = get(SQL.getOutboundProxy);
      if (row === undefined) return null;
      const r = row as Record<string, unknown>;
      return {
        enabled: num(r.enabled) === 1,
        url: r.url === null ? null : String(r.url),
        username: r.username === null ? null : String(r.username),
        passwordEnc: r.password_enc === null ? null : String(r.password_enc),
        noProxy: JSON.parse(String(r.no_proxy)) as string[],
        source: String(r.source) as "ui" | "file",
        revision: num(r.revision),
        updatedAt: num(r.updated_at),
        updatedBy: String(r.updated_by),
      };
    },
    async putOutboundProxy(row) {
      exec(SQL.putOutboundProxy, [
        row.enabled ? 1 : 0,
        row.url,
        row.username,
        row.passwordEnc,
        JSON.stringify(row.noProxy),
        row.source,
        row.revision,
        row.updatedAt,
        row.updatedBy,
      ]);
      return row;
    },
    async getSmtpConfig() {
      const row = get(SQL.getSmtpConfig);
      if (row === undefined) return null;
      const r = row as Record<string, unknown>;
      return {
        enabled: num(r.enabled) === 1,
        host: r.host === null ? null : String(r.host),
        port: num(r.port),
        tls: String(r.tls) as "starttls" | "tls" | "none",
        username: r.username === null ? null : String(r.username),
        passwordEnc: r.password_enc === null ? null : String(r.password_enc),
        fromAddress: r.from_address === null ? null : String(r.from_address),
        replyTo: r.reply_to === null ? null : String(r.reply_to),
        externalBaseUrl: r.external_base_url === null ? null : String(r.external_base_url),
        timeoutMs: num(r.timeout_ms),
        maxAttempts: num(r.max_attempts),
        rateLimitsJson: r.rate_limits_json === null ? null : String(r.rate_limits_json),
        source: String(r.source) as "ui" | "file",
        revision: num(r.revision),
        updatedAt: num(r.updated_at),
        updatedBy: String(r.updated_by),
      };
    },
    async putSmtpConfig(row) {
      exec(SQL.putSmtpConfig, [
        row.enabled ? 1 : 0,
        row.host,
        row.port,
        row.tls,
        row.username,
        row.passwordEnc,
        row.fromAddress,
        row.replyTo,
        row.externalBaseUrl,
        row.timeoutMs,
        row.maxAttempts,
        row.rateLimitsJson,
        row.source,
        row.revision,
        row.updatedAt,
        row.updatedBy,
      ]);
      return row;
    },
    async listAnnouncements() {
      return all(SQL.listAnnouncements).map((r) => rowToAnnouncement(r as Record<string, unknown>));
    },
    async listActiveAnnouncements(now: number) {
      return all(SQL.listActiveAnnouncements, [now, now]).map((r) => rowToAnnouncement(r as Record<string, unknown>));
    },
    async getAnnouncement(id: string) {
      const row = get(SQL.getAnnouncement, [id]);
      return row === undefined ? null : rowToAnnouncement(row as Record<string, unknown>);
    },
    async insertAnnouncement(row) {
      exec(SQL.insertAnnouncement, [row.id, row.title, row.body, row.level, row.enabled ? 1 : 0, row.dismissible ? 1 : 0, row.priority, JSON.stringify(row.targetRoles), row.startsAt, row.endsAt, row.createdAt, row.updatedAt, row.createdBy, row.updatedBy]);
      return row;
    },
    async updateAnnouncement(id, patch) {
      const existing = get(SQL.getAnnouncement, [id]);
      if (existing === undefined) return null;
      const next = { ...rowToAnnouncement(existing as Record<string, unknown>), ...patch };
      exec(SQL.updateAnnouncement, [next.title, next.body, next.level, next.enabled ? 1 : 0, next.dismissible ? 1 : 0, next.priority, JSON.stringify(next.targetRoles), next.startsAt, next.endsAt, next.updatedAt, next.updatedBy, id]);
      return next;
    },
    async deleteAnnouncement(id: string) {
      return exec(SQL.deleteAnnouncement, [id]) > 0;
    },
    async addArtifact(a) {
      exec(SQL.addArtifact, [a.runId, a.stageId, a.name, a.sizeBytes, a.sha256, a.createdAt]);
    },
    async listArtifacts(runId) {
      return all(SQL.listArtifacts, [runId]).map((r) => toArtifact(r as Record<string, unknown>));
    },
    async artifactUsage() {
      const row = get(SQL.artifactUsage) as Record<string, unknown>;
      return { count: num(row.count), bytes: num(row.bytes) };
    },
    async appendAudit(e) {
      exec(SQL.appendAudit, [e.at, e.actor, e.action, e.target, e.workspaceId ?? null, e.details ?? null]);
    },
    async listAudit(opts = {}) {
      const where: string[] = [];
      const args: (string | number)[] = [];
      if (opts.target !== undefined) {
        where.push("target = ?");
        args.push(opts.target);
      }
      if (opts.actor !== undefined) {
        where.push("actor = ?");
        args.push(opts.actor);
      }
      if (opts.workspaceId !== undefined) {
        where.push("workspace_id = ?");
        args.push(opts.workspaceId);
      }
      if (opts.before !== undefined) {
        where.push("seq < ?");
        args.push(opts.before);
      }
      const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      args.push(opts.limit ?? 200);
      return db
        .prepare(`SELECT * FROM audit ${clause} ORDER BY seq DESC LIMIT ?`)
        .all(...args)
        .map((r) => toAudit(r as Record<string, unknown>));
    },
    async backup(destPath) {
      // VACUUM INTO writes a consistent snapshot (incl. committed WAL) live.
      // The path is a SQL string literal; escape embedded quotes.
      db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
    },
    async close() {
      db.close();
    },
  };
}

function toProjectConfigVersion(r: Record<string, unknown>): ProjectConfigVersionRow {
  return {
    seq: num(r.seq),
    projectId: String(r.project_id),
    workspaceId: strOrNull(r.workspace_id),
    at: num(r.at),
    actor: String(r.actor),
    config: JSON.parse(String(r.config)) as ProjectConfig,
  };
}
