/**
 * Wire DTOs returned by the control-plane HTTP API. These are the *contract*
 * shapes — deliberately decoupled from the SQLite row types in `@flowwright/
 * runtime`, even where they currently coincide — so persistence can evolve
 * without breaking clients. The server maps its rows to these; the web app and
 * CLI consume only these.
 */
import type { UiLocale } from "./locales.js";

export type Role = "admin" | "member" | "viewer";

/**
 * A single authorizable capability. The server gates every mutating route on a
 * `Permission` rather than a role, so authorization is one centralized map
 * instead of ad-hoc role rank checks scattered across handlers. Roles are
 * resolved to permissions through {@link ROLE_PERMISSIONS};
 * a principal's effective set is surfaced on {@link MeDto.permissions} so clients
 * can drive UI from capabilities instead of guessing from the role name.
 */
export type Permission =
  | "run:read"
  | "run:trigger"
  | "run:cancel"
  | "run:retry"
  | "project:read"
  | "project:create"
  | "project:update"
  | "project:delete"
  | "secret:write"
  | "credential:read"
  | "credential:write"
  | "worker:read"
  | "worker:drain"
  | "worker:remove"
  | "worker:identity"
  | "audit:read"
  | "settings:read"
  | "settings:admin"
  | "users:admin"
  | "workspace:read"
  | "workspace:create";

/** Every permission, in declaration order — the `admin` set and the closed list
 * that `permissionsForRole`/conformance tests validate against. */
export const ALL_PERMISSIONS: readonly Permission[] = [
  "run:read", "run:trigger", "run:cancel", "run:retry",
  "project:read", "project:create", "project:update", "project:delete",
  "secret:write",
  "credential:read", "credential:write",
  "worker:read", "worker:drain", "worker:remove", "worker:identity",
  "audit:read",
  "settings:read", "settings:admin",
  "users:admin",
  "workspace:read", "workspace:create",
];

/**
 * The role→permission matrix. Higher roles are supersets of lower ones, so the
 * historical role *rank* (viewer < member < admin) is preserved while the unit
 * of authorization becomes the permission. This static map can later be backed
 * by a table without changing callers.
 */
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  viewer: ["run:read", "project:read", "worker:read", "settings:read", "workspace:read"],
  member: [
    "run:read", "project:read", "worker:read", "settings:read", "workspace:read",
    "run:trigger", "run:cancel", "run:retry",
    "credential:read",
  ],
  admin: ALL_PERMISSIONS,
};

/** Resolve a role to its effective permission set. */
export function permissionsForRole(role: Role): readonly Permission[] {
  return ROLE_PERMISSIONS[role];
}

/** A coarse run lifecycle state. Other strings may appear and should be tolerated. */
export const RUN_STATUSES = ["queued", "running", "success", "failed", "cancelled", "skipped"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunSummaryDto {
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
  /** Per-project sequential number (`#N`); null for project-less local/uploaded runs. */
  runNumber: number | null;
  /** Owning workspace; null for project-less local/uploaded runs. */
  workspaceId: string | null;
  /** Who/what started the run: a user name, `webhook:github`, `schedule`, `cli`. */
  triggeredBy: string | null;
  /** The worker that ran (or is running) it; null while queued or for local runs. */
  workerId: string | null;
  /** Worker labels this run requires; `[]` = claimable by any worker. */
  requiredLabels: string[];
  /** Worker capabilities this run requires; `[]` = none. */
  requiredCapabilities: string[];
  /** Scheduling priority; higher is claimed first. Default 0. */
  priority: number;
  /** Source-control context  when the run was triggered by a
   * provider event; null/absent for manual/scheduled/local runs. The event SHA is
   * `gitSha` and the head ref is `gitBranch`. Structurally matches the store's
   * `RunRow.source`, so run reads carry it without an extra mapping. */
  source?: RunSourceControlDto | null;
  /** Commit metadata for `gitSha`, when known; null/absent when no commit was
   * fetched (or the fetch tombstoned with no message). Only attached on the
   * run-detail read, not on list reads. */
  commit?: RunCommitDto | null;
}

/** Commit message/author for the run's `gitSha`. */
export interface RunCommitDto {
  message: string;
  authorName: string | null;
  authoredAt: number | null;
}

/** Provider event context stamped on a provider-triggered run. */
export interface RunSourceControlDto {
  provider: string;
  repositoryId: string;
  eventType: string;
  ref: string;
  changeNumber: number | null;
  deliveryId: string;
}

export interface StageDto {
  runId: string;
  stageId: string;
  name: string;
  status: string;
  durationMs: number;
  attempts: number;
  orderIndex: number;
  startedAt: number;
  finishedAt: number;
}

export interface RunDetailDto {
  run: RunSummaryDto;
  stages: StageDto[];
  /** Per-stage log text, keyed by stageId. Large logs are capped to a trailing
   * slice (see {@link logsTruncated}); fetch the full text from the paged
   * `GET /api/runs/:id/stages/:stageId/log` endpoint. */
  logs: Record<string, string>;
  /** Full on-disk byte size of each stage's log, keyed by stageId. Lets a client
   * tell there is more than the inline slice without fetching it. */
  logSizes?: Record<string, number>;
  /** stageIds whose inline `logs` entry is only the trailing slice of a larger
   * file. Absent/empty when every log fit inline. */
  logsTruncated?: Record<string, boolean>;
  /** True when the exact IR is stored and the run can be replayed (uploaded runs). */
  replayable: boolean;
  /** 1-based position in the queue while `queued`; null otherwise. */
  queuePosition: number | null;
  /** Why a queued run is (not) claimable; null unless queued. */
  capacityState?: CapacityState | null;
  /** Human explanation of `capacityState` (e.g. "waiting for capabilities: docker"); "" when ready. */
  capacityExplanation?: string;
}


/** A byte-range slice of one stage's log, for incremental/paged fetching so a
 * client never has to load a multi-megabyte log in one shot. */
export interface StageLogChunkDto {
  stageId: string;
  /** Byte offset this slice starts at. */
  offset: number;
  /** UTF-8 text of the slice (a boundary may split a multibyte char). */
  content: string;
  /** Offset to pass as `after` for the next slice. */
  nextOffset: number;
  /** Total size of the log in bytes. */
  size: number;
  /** True once `nextOffset` has reached the end of the log. */
  eof: boolean;
}

/** One durably-stored execution event; `(runId, sequence)` is unique & monotonic. */
export interface RunEventDto {
  runId: string;
  sequence: number;
  type: string;
  emittedAt: number;
  workerId: string | null;
  /** The full execution event (an `ExecEvent` from `@flowwright/core`). */
  payload: unknown;
}

/** Cursor page of run events: `cursor` is the last delivered sequence. */
export interface RunEventsPageDto {
  events: RunEventDto[];
  cursor: number;
  status: string;
  done: boolean;
}

export interface ProjectDto {
  id: string;
  /** Owning workspace. */
  workspaceId: string;
  /** Human-readable URL slug, unique within the workspace. */
  slug: string;
  name: string;
  repo: string;
  branch: string | null;
  file: string;
  setup: string | null;
  schedule: string | null;
  /** Archived projects are hidden by default and never auto-triggered. */
  archived: boolean;
  createdAt: number;
  /** Worker labels a run of this project requires; `[]` = any worker. */
  requiredLabels: string[];
  /** Worker capabilities a run of this project requires; `[]` = none. */
  requiredCapabilities: string[];
  /** Default scheduling priority for this project's runs; higher claims first. */
  priority: number;
  /** Cap on simultaneously-running runs of this project; null = unlimited. */
  maxConcurrency: number | null;
  /** Soft-affinity worker labels for this project's runs; `[]` = none. */
  preferredLabels: string[];
}

/** One immutable snapshot of a project's editable config (revision history). */
export interface ProjectConfigVersionDto {
  /** Version cursor; higher = newer. */
  seq: number;
  projectId: string;
  workspaceId: string | null;
  /** When the snapshot was taken (epoch-ms). */
  at: number;
  /** Principal that made the change. */
  actor: string;
  /** The editable config at this revision (`id`/`archived`/`createdAt` excluded). */
  config: {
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
  };
}

export interface ProjectLastRunDto {
  id: string;
  status: string;
  finishedAt: number | null;
}

/** Workspace-scoped role. Distinct from the server `Role`. */
export type WorkspaceRole = "workspace_admin" | "workspace_member" | "workspace_viewer";

export interface WorkspaceDto {
  id: string;
  slug: string;
  name: string;
  createdAt: number;
  archived: boolean;
  /** Cap on simultaneously-running runs across the workspace; null = unlimited. */
  maxConcurrency: number | null;
  /** Retention window in days for this workspace's runs; null = inherit instance default. */
  retentionDays: number | null;
  /** Worker labels a project here may require (routing ceiling); null = unrestricted. */
  allowedLabels: string[] | null;
  /** Artifact storage quota in bytes; null = unlimited. */
  artifactQuotaBytes: number | null;
}

/** Server-computed actions the caller may perform in this workspace. */
export interface WorkspaceCapabilitiesDto {
  read: boolean;
  createProject: boolean;
  updateProject: boolean;
  deleteProject: boolean;
  triggerRun: boolean;
  cancelRun: boolean;
  retryRun: boolean;
  manageCredentials: boolean;
  manageMembers: boolean;
  manageSettings: boolean;
  archiveWorkspace: boolean;
  readActivity: boolean;
  /** Connect/sync/disconnect source-control provider installations. */
  manageIntegrations: boolean;
}

/** A workspace plus the calling principal's effective role in it. `instance_admin`
 * marks an instance admin (full access to every workspace, not a member role). */
export interface WorkspaceWithRoleDto extends WorkspaceDto {
  role: WorkspaceRole | "instance_admin";
  capabilities: WorkspaceCapabilitiesDto;
  /** Bounded hub-summary fields (doc 34). Optional so a newer client tolerates an
   * older server and a summary-query failure degrades to basic selection. */
  projectCount?: number;
  /** Most recent run activity, ms epoch (matches other DTO timestamps). */
  lastActivityAt?: number;
  /** Currently active (queued or running) runs in the workspace. */
  activeRunCount?: number;
  /** At most one coarse, non-leaking signal to raise on a workspace card. */
  attention?: { kind: "failed_runs" | "setup_required"; count?: number };
}

/** Cursor page used by workspace-qualified collection endpoints. */
export interface PageDto<T> {
  items: T[];
  nextCursor: string | null;
}

export interface WorkspaceMemberDto {
  workspaceId: string;
  userId: string;
  /** The member's name (joined from the user row) for display. */
  userName: string;
  role: WorkspaceRole;
  createdAt: number;
}

/** Operator usage/storage summary for a workspace. */
export interface WorkspaceUsageDto {
  workspaceId: string;
  runsTotal: number;
  /** Run counts keyed by status (queued/running/success/failed/…). */
  runsByStatus: Record<string, number>;
  /** Total bytes of artifacts stored across the workspace's runs. */
  artifactBytes: number;
}

export interface ProjectWithStatusDto extends ProjectDto {
  lastRun: ProjectLastRunDto | null;
  /** Share of terminal runs (success ÷ success+failed) over a recent window, as
   * a 0–100 percentage; null when there are no finished runs yet. Optional so a
   * newer client tolerates an older server that doesn't compute it. */
  successRate?: number | null;
}

export interface ProjectDetailDto {
  project: ProjectDto;
  runs: RunSummaryDto[];
}

/** The repository's real branches (via the SCM provider) for the "run against branch" picker.
 * `branches` is empty for a manual/non-SCM project or when the provider is unavailable. */
export interface RepoBranchesDto {
  defaultBranch: string | null;
  branches: string[];
}

/** One ref (git branch, or a `pr/N` / `mr/N` pull/merge request) the project's runs have
 * targeted, with its most recent run — the project Branches overview. */
export interface ProjectBranchDto {
  /** Display key: the branch name, or `pr/N` / `mr/N` for a pull/merge request. */
  ref: string;
  kind: "branch" | "pull_request";
  /** The git branch (null for a PR ref). */
  branch: string | null;
  /** The PR/MR number (null for a branch ref). */
  changeNumber: number | null;
  /** Total runs on this ref. */
  total: number;
  lastRun: ProjectLastRunDto | null;
  /** Start time of the most recent run on this ref (for sorting/recency). */
  lastStartedAt: number;
}

/** How a stage differs between the two compared runs. */
export type StageChange = "added" | "removed" | "status-changed" | "slower" | "faster" | "unchanged";

/** One stage's diff between a baseline run and the target run. */
export interface StageComparisonDto {
  stageId: string;
  name: string;
  change: StageChange;
  /** Status/duration in the baseline run; null when the stage is new (`added`). */
  baseStatus: string | null;
  baseDurationMs: number | null;
  /** Status/duration in the target run; null when the stage was dropped (`removed`). */
  targetStatus: string | null;
  targetDurationMs: number | null;
  /** target − base (ms); null unless the stage ran in both. */
  durationDeltaMs: number | null;
}

/** A run-to-run comparison: the target run versus an older baseline
 * (typically the last successful run of the same project). */
export interface RunComparisonDto {
  base: RunSummaryDto;
  target: RunSummaryDto;
  /** target − base total duration (ms); null when either is unknown. */
  durationDeltaMs: number | null;
  stages: StageComparisonDto[];
}

/** Trigger accepted onto the queue (async). */
export interface RunQueuedDto {
  runId: string;
  /** Per-project sequential number of the queued run; null for project-less runs
   * or an older server that predates numbering. Lets the client build the pretty
   * `/projects/<slug>/runs/<N>` URL without a follow-up fetch. */
  runNumber?: number | null;
  status: "queued";
}

/** A run executed synchronously to completion. */
export interface RunResultDto {
  runId: string;
  status: string;
  exitCode: number;
}

export interface QueueStatsDto {
  queued: number;
  running: number;
  concurrency: number;
  /** Queued runs grouped by {@link CapacityState}. Absent if not computed. */
  byCapacityState?: Record<CapacityState, number>;
}

/** Result of a cancel request: `cancelled` (was queued), `cancelling` (running,
 * the owning worker will abort it), or `already-terminal` (no-op). */
export interface CancelResultDto {
  outcome: "cancelled" | "cancelling" | "already-terminal";
  status: string;
}

export interface MeDto {
  authenticated: boolean;
  open: boolean;
  role: Role;
  /** The caller's effective permissions — the server's authorization decision,
   * resolved so clients drive UI from capabilities rather than the role name. */
  permissions: Permission[];
  id?: string;
  name?: string;
  /** The caller's login email, when set. */
  email?: string;
  /** Preferred web UI locale; null/absent follows device and instance defaults. */
  locale?: UiLocale | null;
  /** Preferred IANA display timezone; null/absent renders times in the browser zone. */
  timezone?: string | null;
  forcePasswordChange?: boolean;
  /** True on an untouched first-run instance (only the bootstrap admin exists and
   * still holds its temporary password). Signals the SPA to show the onboarding
   * wizard instead of the login page. Only ever set on an unauthenticated response. */
  setupRequired?: boolean;
  /** MFA: active method enrolled / policy covers the user / this session
   * must enroll before ordinary use / this session has fresh MFA (for step-up). */
  mfaEnabled?: boolean;
  mfaRequired?: boolean;
  mfaEnrollmentRequired?: boolean;
  mfaVerified?: boolean;
}

/** A managed user. Never carries the token or its hash. */
export interface UserDto {
  id: string;
  name: string;
  role: Role;
  createdAt: number;
  hasPassword: boolean;
  forcePasswordChange: boolean;
  /** `human` (logs in with a password) or `service` (password-less, token-only automation). */
  kind: "human" | "service";
  /** Optional login email (unique), or null. */
  email: string | null;
  /** For a `service` account, the one workspace it is confined to (`workspace:read`
   * only), or null for a global account. Always null for humans. */
  workspaceScope: string | null;
  /** Non-sensitive MFA status for admin lists. */
  mfaEnabled?: boolean;
  mfaRequired?: boolean;
}

/** A freshly created/rotated user token — returned **once**, never stored or
 * re-readable. The client must capture it immediately. */
export interface UserTokenDto {
  id: string;
  name: string;
  role: Role;
  token: string;
  temporaryPassword?: string;
}

/** A server-owned worker identity, without its token (only the hash is
 * stored). `trustedLabels` are the labels a worker presenting this token earns. */
export interface WorkerIdentityDto {
  name: string;
  trustedLabels: string[];
  revoked: boolean;
  createdAt: number;
  /** Last successful registration with this identity, or null if never used. */
  lastSeenAt: number | null;
}

/** A freshly minted/rotated worker enrollment token — returned **once**, never
 * stored or re-readable. Deploy it to the worker as `FW_WORKER_TOKEN`. */
export interface WorkerIdentityTokenDto {
  name: string;
  trustedLabels: string[];
  token: string;
}

/**
 * A **safe**, non-secret summary of how the server is configured for the
 * Settings area. It carries facts that `/api/me`,
 * `/api/health`, `/api/storage`, and `/api/metrics` don't fully answer — auth
 * mode, what security features are enabled, the worker model, and retention.
 * It must NEVER expose token/secret values, secret keys, env, or private paths —
 * only booleans, counts, and already-public numbers.
 */
export interface ServerConfigDto {
  auth: {
    /** How authentication is applied. `required` (the default) enforces auth,
     * bootstrapping a first admin if none exists; `disabled` leaves the server open. */
    mode: "required" | "disabled";
    /** Whether requests need a configured identity. False means the server is open. */
    configured: boolean;
    open: boolean;
    /** Number of stored users, or null when the caller may not see it. */
    users: number | null;
    /** Effective MFA policy. Absent on older servers. */
    mfaPolicy?: MfaPolicy;
    /** Enrolled / non-enrolled human counts, for the security page. Admin-only. */
    mfaEnrolled?: number | null;
    mfaHumans?: number | null;
    /** Effective self-service registration mode. Absent on older servers. */
    registration?: RegistrationMode;
  };
  security: {
    webhookConfigured: boolean;
    secretKeyConfigured: boolean;
    rateLimitConfigured: boolean;
    /** Effective rate-limit settings, present when rate limiting is on. */
    rateLimit?: { limit: number; windowMs: number };
  };
  /** Boot-time infrastructure config (restart to change). Non-secret values are
   * shown to any reader; `dataDir` (a private path) is included only for admins. */
  infra: {
    /** The configured listen port (public — clients connect to it). */
    port: number;
    /** Whether the port came from the config file or the environment. */
    portSource: "file" | "env";
    /** Absolute data directory; present only when the caller is an admin. */
    dataDir?: string;
    /** Public base URL; null when unset. Admin-editable runtime knob. */
    externalBaseUrl: string | null;
  };
  runtime: {
    /** "in-process" when the server runs a worker pool; "delegated" when workers are external. */
    workersMode: "in-process" | "delegated";
    concurrency: number;
    workerProtocol: number;
    /** Effective server log level (editable at runtime). */
    logLevel: "debug" | "info" | "warn" | "error";
  };
  retention: {
    /** Artifact quota in bytes, when a retention policy sets one. */
    artifactQuotaBytes?: number;
    /** Max runs kept per project (oldest pruned beyond this), when set. */
    keepPerProject?: number;
    /** Max run age in days before pruning, when set. */
    maxAgeDays?: number;
    /** The manual GC action (`POST /api/admin/gc`) is available. */
    gcAvailable: boolean;
  };
  /** Web UI appearance defaults. `defaultTheme` seeds a user's theme when they
   * haven't chosen one; `enforceTheme` locks it so the per-user switcher is
   * disabled and everyone renders the admin theme. Absent on older servers. */
  ui?: {
    defaultTheme: ThemeMode;
    enforceTheme: boolean;
    defaultLocale: UiLocale;
    /** Instance-wide default display timezone (IANA), or null for browser-auto. */
    defaultTimezone?: string | null;
  };
  /** Instance-wide flag: the optional first-run "getting started" wizard has been
   * completed or dismissed by an admin. Absent on older servers (treated as false). */
  onboardingDismissed?: boolean;
  /** Provenance of each editable knob (config-as-code): `file` means it's set in
   * the config file and a UI edit will revert on the next reload; `ui` is a runtime
   * `PATCH /api/config` override; `env` is the boot default. Absent on older servers. */
  sources?: {
    authMode: ConfigValueSource;
    mfaPolicy?: ConfigValueSource;
    registrationMode?: ConfigValueSource;
    logLevel: ConfigValueSource;
    concurrency: ConfigValueSource;
    rateLimit: ConfigValueSource;
    retentionArtifactQuotaBytes: ConfigValueSource;
    retentionKeepPerProject: ConfigValueSource;
    retentionMaxAgeDays: ConfigValueSource;
    theme: ConfigValueSource;
    enforceTheme: ConfigValueSource;
    defaultLocale: ConfigValueSource;
    defaultTimezone?: ConfigValueSource;
    externalBaseUrl: ConfigValueSource;
  };
}

/** MFA enforcement policy. `optional` lets users self-enroll;
 * `required_privileged` forces admins + workspace admins; `required_all` forces
 * every human user. `optional` is the upgrade/boot default. */
export type MfaPolicy = "optional" | "required_privileged" | "required_all";
export const MFA_POLICIES: readonly MfaPolicy[] = ["optional", "required_privileged", "required_all"];

/** Self-service registration mode. `closed` (the hard default) blocks the
 * anonymous register endpoint; `open` lets any visitor create a local `member`. */
export type RegistrationMode = "closed" | "open";
export const REGISTRATION_MODES: readonly RegistrationMode[] = ["closed", "open"];

/** The web app's colour theme. `system` follows the viewer's OS preference. */
export type ThemeMode = "light" | "dark" | "system";


/** Where an editable config value currently comes from. */
export type ConfigValueSource = "file" | "ui" | "env";

/**
 * The outbound-proxy configuration as read by an admin — never the
 * password. `hasPassword` is a presence flag; the plaintext and encrypted blob
 * never cross the API. `restartRequired` is true while `configuredRevision`
 * differs from the revision the process actually booted with.
 */
export interface OutboundProxyConfigDto {
  enabled: boolean;
  url: string | null;
  username: string | null;
  hasPassword: boolean;
  noProxy: string[];
  source: "ui" | "file" | "default";
  configuredRevision: number | null;
  activeRevision: number | null;
  restartRequired: boolean;
}

/**
 * The fleet-default SMTP (email delivery) config as returned to admins. The
 * password is never returned — only `hasPassword`. `activeRevision` is the
 * revision the running delivery worker uses; it equals `configuredRevision`
 * because SMTP is hot-applied on save (no restart). `source: "file"` rows are
 * declared in the config file and read-only in the UI.
 */
export interface SmtpConfigDto {
  enabled: boolean;
  host: string | null;
  port: number;
  tls: "starttls" | "tls" | "none";
  username: string | null;
  hasPassword: boolean;
  from: string | null;
  replyTo: string | null;
  externalBaseUrl: string | null;
  timeoutMs: number;
  maxAttempts: number;
  rateLimits: { perUserPerHour: number; perWorkspacePerHour: number; perInstancePerHour: number } | null;
  source: "ui" | "file" | "default";
  configuredRevision: number | null;
  activeRevision: number | null;
}

/** An admin-authored, instance-wide Markdown announcement banner. Reads are open to
 * any authenticated user; writes require `settings:admin`. */
export interface AnnouncementDto {
  id: string;
  /** Optional heading shown above the body. */
  title: string | null;
  /** Sanitized HTML (authored in a rich-text editor). */
  body: string;
  level: "info" | "warning" | "critical";
  enabled: boolean;
  dismissible: boolean;
  /** Higher shows first. */
  priority: number;
  /** Roles this announcement targets; empty = everyone. */
  targetRoles: Role[];
  /** Schedule window (epoch ms); null = unbounded on that end. */
  startsAt: number | null;
  endsAt: number | null;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  updatedBy: string;
}

/** Result of an isolated proxy connection test — sanitized, no secret material. */
export interface OutboundProxyTestResultDto {
  success: boolean;
  elapsedMs: number;
  destinationHost: string;
  routed: "proxy" | "bypass";
  /** Stable failure category, or null on success. */
  category:
    | "dns"
    | "connect"
    | "proxy_auth"
    | "tls"
    | "timeout"
    | "destination_status"
    | "other"
    | null;
}

/** Webhook accepted: which projects it triggered, and the pushed branch. */
export interface WebhookAcceptedDto {
  triggered: string[];
  branch: string | null;
}

/**
 * A first-class credential — metadata only, never the stored value.
 * `scopeRef` is the project id for project scope, `null` for instance scope.
 */
export interface CredentialDto {
  id: string;
  name: string;
  type: string;
  scopeKind: string;
  scopeRef: string | null;
  provider: string;
  /** Worker labels permitted to use this credential; null = unrestricted. */
  allowedWorkerLabels: string[] | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

/** A project that has used a credential, derived from `credential.use` audit. */
export interface CredentialDependentDto {
  projectId: string;
  /** Resolved project name, or null if the project no longer exists. */
  projectName: string | null;
  /** Distinct stage ids that used the credential. */
  stages: string[];
  lastUsedAt: number;
}

/**
 * Full operability view for one credential: metadata, who depends on it
 * (from use audit), and its complete audit trail — never the value.
 */
export interface CredentialDetailDto {
  credential: CredentialDto;
  dependents: CredentialDependentDto[];
  audit: AuditEventDto[];
}

/** One immutable audit record: who did what, to what, and when. */
export interface AuditEventDto {
  seq: number;
  at: number;
  actor: string;
  action: string;
  target: string;
  workspaceId: string | null;
  details: unknown;
}

/** Health/readiness probe (CP-0010). `status` is `degraded` (and the endpoint
 * answers 503) when a dependency check fails, so an orchestrator can gate
 * traffic. Served at `GET /api/health` and `GET /healthz`. */
export interface HealthDto {
  status: "ok" | "degraded";
  /** Milliseconds since the server started. */
  uptimeMs: number;
  /** The store's schema version the server migrates to (CP-0006). */
  schemaVersion: number;
  /** The worker↔server protocol version this server expects. Operators compare
   * it against each worker's `protocol` to spot skew during a rolling upgrade. */
  serverProtocol: number;
  /** Server build version, when known. */
  version?: string;
  checks: { store: "ok" | "error" };
}

/** A collected run output. Bytes are retrievable from the server without
 * touching a worker's filesystem; `sha256` is the integrity check. */
export interface ArtifactDto {
  runId: string;
  /** The stage that produced it. */
  stageId: string;
  /** Path relative to the workspace (e.g. `dist/app.js`); also the download key. */
  name: string;
  sizeBytes: number;
  sha256: string;
  createdAt: number;
}

/** A single test case parsed from a JUnit report artifact. */
export type TestStatus = "passed" | "failed" | "skipped" | "error";
export interface TestCaseDto {
  name: string;
  classname: string | null;
  status: TestStatus;
  timeMs: number;
  /** Failure/error message, when the case did not pass. */
  message: string | null;
}

/** A test suite from one JUnit artifact, linked to the stage that produced it. */
export interface TestSuiteDto {
  name: string;
  /** The stage whose artifact this report came from. */
  stageId: string;
  /** The artifact file the suite was parsed from. */
  artifact: string;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  timeMs: number;
  cases: TestCaseDto[];
}

/** Parsed JUnit test results for a run, linked to producing stages. */
export interface TestResultsDto {
  suites: TestSuiteDto[];
  totals: { tests: number; failures: number; errors: number; skipped: number; timeMs: number };
}

/** Aggregate storage usage, so a team can explain disk use without
 * accessing worker filesystems. */
export interface StorageUsageDto {
  artifacts: { count: number; bytes: number };
  /** Shared build cache usage. */
  cache: { entries: number; bytes: number };
  /** Configured artifact storage quota in bytes (retention GC), if any. */
  quota?: number;
}

/** Result of a retention GC sweep. */
export interface GcReportDto {
  prunedRuns: number;
  freedBytes: number;
  runIds: string[];
}

/** Point-in-time queue and worker metrics (CP-0012). Also rendered as Prometheus
 * text when requested with `Accept: text/plain` or `?format=prometheus`. */
export interface MetricsDto {
  queue: { queued: number; running: number; concurrency: number; byCapacityState?: Record<CapacityState, number> };
  /** Notification delivery-queue rows by state, when email is enabled. */
  notificationDeliveries?: Record<string, number>;
  /** Closed-but-unsent digest windows. */
  digestBacklog?: number;
  /** Outbox lag: unprocessed notification events + the oldest event's age. */
  notificationEventsUnprocessed?: number;
  notificationEventsOldestAgeMs?: number | null;
  /** 1 while the email circuit breaker is open. */
  emailCircuitOpen?: number;
  workers: {
    total: number;
    online: number;
    stale: number;
    draining: number;
    incompatible: number;
    /** Aggregate execution slots across all workers. */
    slots?: { total: number; active: number; available: number };
    /** Oldest worker's heartbeat age in ms (`now - min(lastSeen)`), 0 if none. */
    heartbeatAgeMaxMs?: number;
  };
  /** In-process runtime counters. Present when the host wires a
   * metrics registry; reflects in-process execution on a single host. */
  runtime?: {
    /** `claimNextRun` timing/outcomes. `durationMsSum`/`count` give avg + rate. */
    claim: { count: number; failures: number; busy: number; durationMsSum: number };
    /** Run-event append throughput. */
    events: { appended: number };
    /** Instrumented DB write paths (claim, append, heartbeat). */
    db: { writes: number; busy: number; durationMsSum: number };
    /** Live SSE connections currently streaming run events. */
    sse: { connections: number };
    /** Outbound platform egress by route/result. Absent on older servers. */
    outbound?: {
      proxy: { ok: number; error: number };
      direct: { ok: number; error: number };
      failures: Record<string, number>;
    };
    /** Self-service registration attempts by outcome. Absent on older servers. */
    registration?: {
      created: number;
      closed: number;
      invalid: number;
      conflict: number;
      limited: number;
      error: number;
    };
  };
}

/** Time-window run aggregates for the operator dashboard (additive read). The
 * success window is `windowDays`; `runs24h` is throughput over the last 24h. */
export interface MetricsSummaryDto {
  windowDays: number;
  /** Success rate (0–100) over decided (success/failed) runs in the window; null if none. */
  successRate: number | null;
  avgDurationMs: number | null;
  p95DurationMs: number | null;
  /** Runs started in the last 24 hours. */
  runs24h: number;
  /** Runs started within `windowDays`. */
  total: number;
  /** Daily run buckets (oldest first, zero-filled) over the last 14 days; absent on older servers. */
  daily?: Array<{ dayStartMs: number; total: number; success: number; failed: number }>;
}

/** Global search results (additive read): runs matching a free-text query. */
export interface SearchResultDto {
  runs: RunSummaryDto[];
}

export type WorkerStatus = "online" | "stale" | "draining" | "incompatible";

/** A registered execution worker, with derived health. */
export interface WorkerDto {
  id: string;
  host: string;
  pid: number;
  concurrency: number;
  /** Runs currently executing (last heartbeat). */
  active: number;
  labels: string[];
  /** Abilities the worker provides, e.g. `docker`, `linux`, `arm64`. */
  capabilities: string[];
  /** Free execution slots: `max(0, concurrency - active)`. */
  availableSlots: number;
  /** Free-form build version, for display. */
  version: string;
  /** Worker↔server protocol version this worker speaks. */
  protocol: number;
  startedAt: number;
  lastSeen: number;
  status: WorkerStatus;
  /** The server-owned identity  this worker authenticated as, or null when
   * it presented no/invalid enrollment token (an untrusted worker). */
  identity: string | null;
  /** True iff the worker authenticated against a known, non-revoked identity. */
  trusted: boolean;
  /** Server-assigned labels. Privileged gates (production routing,
   * credential access) match these only; {@link labels} are untrusted routing hints. */
  trustedLabels: string[];
  /** Outbound proxy mode this worker booted with. Null/absent on older workers. */
  proxyMode?: "inherit" | "disabled" | "custom" | null;
  /** The proxy revision an inheriting worker is running; null for disabled/custom. */
  proxyRevision?: number | null;
  /** True when an inheriting worker is behind the configured proxy revision
   * (needs a restart to pick it up). */
  proxyStale?: boolean;
}

/**
 * Why a queued run is (not) claimable. A read-model hint, not a run state.
 * - `ready` — a compatible worker has a free slot.
 * - `waiting_capacity` — compatible workers exist but are saturated.
 * - `blocked_no_worker` — no online compatible worker exists.
 * - `blocked_draining` — only compatible workers are draining.
 * - `blocked_incompatible` — only matching workers are stale/protocol-incompatible.
 */
export type CapacityState = "ready" | "waiting_capacity" | "blocked_no_worker" | "blocked_draining" | "blocked_incompatible";

/** A single worker plus the recent runs it executed (for the worker detail view). */
export interface WorkerDetailDto {
  worker: WorkerDto;
  runs: RunSummaryDto[];
}

// ── Source-control provider integration ──

/** Provider capability flags. Core code requests a capability and degrades
 * explicitly when a provider lacks it (GitHub checks vs. GitLab commit statuses). */
export interface ProviderCapabilitiesDto {
  commitStatus: boolean;
  richChecks: boolean;
  pullRequestComments: boolean;
  repositoryDiscovery: boolean;
  /** Can list branches + test a path at a ref (multibranch auto-onboarding). */
  fileDiscovery: boolean;
  /** Can enumerate open pull/merge requests (per-PR auto-onboarding). */
  pullRequestDiscovery: boolean;
  /** Can list org/group members (org-member→workspace-member mapping). */
  memberDiscovery: boolean;
}

/** A provider account a user has linked (proven via OAuth) — shown on the profile page
 * and used to map org members to workspace members. */
export interface ExternalIdentityDto {
  configId: string;
  provider: string;
  /** The provider login the user proved ownership of. */
  login: string;
  verifiedAt: number;
}

/** A source-control provider app available to connect (multiple app configurations: many
 * per provider, each addressed by its config `id`). */
export interface ProviderDto {
  /** App config id — the install-route key (multiple app configurations). */
  id: string;
  /** Adapter key, e.g. `github`, `gitlab`, `fake`. */
  provider: string;
  /** Admin-facing label distinguishing two apps of the same provider (null for the fake/dev app). */
  label: string | null;
  /** Human display name. */
  displayName: string;
  capabilities: ProviderCapabilitiesDto;
}

/** Lifecycle state of a connected installation. */
export type ProviderInstallationState = "pending" | "active" | "suspended" | "degraded" | "revoked";

/** A connected provider installation. Never carries credential material. */
export interface ProviderInstallationDto {
  id: string;
  workspaceId: string;
  provider: string;
  /** App config this installation belongs to (multiple app configurations) — reconnect targets it. */
  configId: string;
  accountLogin: string;
  accountType: string;
  /** Account/namespace avatar URL the provider reports (hotlinked), or null. */
  avatarUrl: string | null;
  baseUrl: string | null;
  state: ProviderInstallationState;
  /** Granted permissions the provider reports (e.g. `{ contents: "read" }`). */
  permissions: Record<string, string>;
  repositorySelection: string;
  repositoryCount: number;
  createdAt: number;
  updatedAt: number;
  lastSyncAt: number | null;
  /** Auto-onboarding: scan this org and auto-create branch-projects. */
  autoScanEnabled: boolean;
  /** Pipeline file the scan looks for (null → instance default `pipeline.ts`). */
  pipelinePath: string | null;
  lastScanAt: number | null;
  /** Per-PR onboarding: discover open PRs/MRs and auto-create PR-projects. */
  discoverPullRequests: boolean;
  /** Org-member→workspace-member mapping: sync this org's members into its workspace. */
  syncMembers: boolean;
}

/** A repository discovered through an installation. Identity is `providerRepositoryId`. */
export interface ProviderRepositoryDto {
  providerRepositoryId: string;
  owner: string;
  name: string;
  fullName: string;
  cloneUrl: string;
  webUrl: string;
  defaultBranch: string | null;
  visibility: string | null;
  archived: boolean;
}

/** Provider-neutral trigger policy for a linked project. */
export interface TriggerPolicyDto {
  push?: { branches: string[] };
  pullRequest?: { actions: string[] };
  tag?: { patterns: string[] };
}

/** A project's link to one provider repository (with its trigger policy). */
export interface ProjectRepositoryLinkDto {
  projectId: string;
  workspaceId: string;
  installationId: string;
  provider: string;
  /** The linked installation's account avatar URL (hotlinked), or null. */
  avatarUrl: string | null;
  providerRepositoryId: string;
  repositoryFullName: string | null;
  defaultBranch: string | null;
  pipelinePath: string;
  triggers: TriggerPolicyDto | null;
  createdAt: number;
  updatedAt: number;
}

/** Instance-level source-control provider *app* registration: the admin-
 * managed GitHub App / GitLab OAuth app the whole server uses. Never carries secret
 * material — `hasSecret` reports whether an encrypted secret is stored. The callback
 * and webhook URLs are derived from the server's `externalBaseUrl` for the admin to
 * paste into the provider's app settings; null when `externalBaseUrl` is unset. */
export interface SourceControlProviderConfigDto {
  /** Surrogate id (multiple app configurations) — the registry/webhook/route key. */
  id: string;
  /** Adapter key, e.g. `github`, `gitlab`. Non-unique (many apps per type). */
  provider: string;
  /** Admin-facing label distinguishing two apps of the same provider (optional). */
  label: string | null;
  /** Human display name. */
  displayName: string;
  /** Whether a config row exists and is enabled (i.e. the adapter is registered). */
  configured: boolean;
  enabled: boolean;
  /** GitHub App id (github only). */
  appId: string | null;
  /** GitHub App URL handle for the install redirect (github only). */
  appSlug: string | null;
  /** OAuth client id (github optional, gitlab required). */
  clientId: string | null;
  /** Self-managed provider base URL (GHE / self-hosted GitLab), or null for SaaS. */
  baseUrl: string | null;
  /** Whether an encrypted secret blob (private key / webhook secret / client secret)
   * is stored. The secret itself is never returned. */
  hasSecret: boolean;
  /** Provider setup/OAuth callback URL to configure in the provider app, derived from
   * `externalBaseUrl`; null when it is unset. */
  callbackUrl: string | null;
  /** OAuth callback for the user account-link flow. A separate URL from
   * `callbackUrl`, and the provider app must have BOTH registered — an app with
   * only the install callback links installations fine and fails account linking. */
  accountCallbackUrl: string | null;
  /** Provider webhook URL to configure in the provider app; null when unset. */
  webhookUrl: string | null;
  updatedAt: number | null;
}

/** Result of a provider app-config connection test. `ok` = credentials
 * authenticated against the provider; `detail` is a short, secret-free explanation. */
export interface SourceControlProviderTestDto {
  ok: boolean;
  detail: string | null;
}

/** A received webhook delivery (redacted — never signatures/tokens/payloads). */
export interface ProviderDeliveryDto {
  id: string;
  installationId: string | null;
  provider: string;
  providerDeliveryId: string;
  eventType: string;
  signatureValid: boolean;
  status: "received" | "processed" | "skipped" | "failed";
  receivedAt: number;
  processedAt: number | null;
  attemptCount: number;
  /** Non-sensitive error summary, if the delivery failed. */
  lastError: string | null;
}
