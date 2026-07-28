/**
 * Runtime schemas for the highest-risk *response* DTOs — the ones the web app
 * renders directly and would break on silently if the server drifted. The
 * request side ({@link./requests.ts}) already validates untrusted *input*;
 * these validate trusted *output* so server/contract drift fails loudly in
 * tests and in development instead of producing a blank or crashed view.
 *
 * The TypeScript interfaces in {@link./dtos.ts} remain the source of truth;
 * these schemas mirror them and a conformance test keeps the two in lock-step.
 * Status strings stay `z.string` on purpose — the contract documents that
 * "other strings may appear and should be tolerated", so we validate the shape,
 * not the closed set of lifecycle values.
 */
import { z } from "zod";
import { UiLocaleSchema } from "./locales.js";

export const RunSummaryDtoSchema = z.object({
  id: z.string(),
  pipeline: z.string(),
  status: z.string(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  durationMs: z.number().nullable(),
  exitCode: z.number().nullable(),
  gitBranch: z.string().nullable(),
  gitSha: z.string().nullable(),
  projectId: z.string().nullable(),
  // Optional on the wire so an older server (no run numbers) still validates.
  runNumber: z.number().nullable().optional(),
  workspaceId: z.string().nullable(),
  triggeredBy: z.string().nullable(),
  workerId: z.string().nullable(),
  // Optional on the wire so an older server (no source context) still validates.
  source: z
    .object({ provider: z.string(), repositoryId: z.string(), eventType: z.string(), ref: z.string(), changeNumber: z.number().nullable(), deliveryId: z.string() })
    .nullable()
    .optional(),
  // Optional on the wire so an older server (no commit metadata) still validates.
  commit: z
    .object({ message: z.string(), authorName: z.string().nullable(), authoredAt: z.number().nullable() })
    .nullable()
    .optional(),
});

export const StageDtoSchema = z.object({
  runId: z.string(),
  stageId: z.string(),
  name: z.string(),
  status: z.string(),
  durationMs: z.number(),
  attempts: z.number(),
  orderIndex: z.number(),
  startedAt: z.number(),
  finishedAt: z.number(),
});

export const RunDetailDtoSchema = z.object({
  run: RunSummaryDtoSchema,
  stages: z.array(StageDtoSchema),
  logs: z.record(z.string(), z.string()),
  logSizes: z.record(z.string(), z.number()).optional(),
  logsTruncated: z.record(z.string(), z.boolean()).optional(),
  replayable: z.boolean(),
  queuePosition: z.number().nullable(),
});

export const StageComparisonDtoSchema = z.object({
  stageId: z.string(),
  name: z.string(),
  change: z.enum(["added", "removed", "status-changed", "slower", "faster", "unchanged"]),
  baseStatus: z.string().nullable(),
  baseDurationMs: z.number().nullable(),
  targetStatus: z.string().nullable(),
  targetDurationMs: z.number().nullable(),
  durationDeltaMs: z.number().nullable(),
});

export const RunComparisonDtoSchema = z.object({
  base: RunSummaryDtoSchema,
  target: RunSummaryDtoSchema,
  durationDeltaMs: z.number().nullable(),
  stages: z.array(StageComparisonDtoSchema),
});

export const StageLogChunkDtoSchema = z.object({
  stageId: z.string(),
  offset: z.number(),
  content: z.string(),
  nextOffset: z.number(),
  size: z.number(),
  eof: z.boolean(),
});

export const RunEventDtoSchema = z.object({
  runId: z.string(),
  sequence: z.number(),
  type: z.string(),
  emittedAt: z.number(),
  workerId: z.string().nullable(),
  payload: z.unknown(),
});

export const RunEventsPageDtoSchema = z.object({
  events: z.array(RunEventDtoSchema),
  cursor: z.number(),
  status: z.string(),
  done: z.boolean(),
});

export const ProjectDtoSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  // Optional on the wire so an older server (no slug) still validates.
  slug: z.string().optional(),
  name: z.string(),
  repo: z.string(),
  branch: z.string().nullable(),
  file: z.string(),
  setup: z.string().nullable(),
  schedule: z.string().nullable(),
  archived: z.boolean(),
  createdAt: z.number(),
  requiredLabels: z.array(z.string()),
  requiredCapabilities: z.array(z.string()),
  priority: z.number(),
  maxConcurrency: z.number().nullable(),
  preferredLabels: z.array(z.string()),
});

export const ProjectWithStatusDtoSchema = ProjectDtoSchema.extend({
  lastRun: z.object({ id: z.string(), status: z.string(), finishedAt: z.number().nullable() }).nullable(),
  // Optional on the wire so a newer web build tolerates an older server that
  // doesn't send it yet (shows "—" until the server is rebuilt).
  successRate: z.number().nullable().optional(),
});

export const ProjectDetailDtoSchema = z.object({
  project: ProjectDtoSchema,
  runs: z.array(RunSummaryDtoSchema),
});

export const ProjectBranchDtoSchema = z.object({
  ref: z.string(),
  kind: z.enum(["branch", "pull_request"]),
  branch: z.string().nullable(),
  changeNumber: z.number().nullable(),
  total: z.number(),
  lastRun: z.object({ id: z.string(), status: z.string(), finishedAt: z.number().nullable() }).nullable(),
  lastStartedAt: z.number(),
});

export const ProjectBranchesDtoSchema = z.array(ProjectBranchDtoSchema);

export const RepoBranchesDtoSchema = z.object({
  defaultBranch: z.string().nullable(),
  branches: z.array(z.string()),
});

const WorkspaceRoleSchema = z.enum(["workspace_admin", "workspace_member", "workspace_viewer"]);

export const WorkspaceCapabilitiesDtoSchema = z.object({
  read: z.boolean(),
  createProject: z.boolean(),
  updateProject: z.boolean(),
  deleteProject: z.boolean(),
  triggerRun: z.boolean(),
  cancelRun: z.boolean(),
  retryRun: z.boolean(),
  manageCredentials: z.boolean(),
  manageMembers: z.boolean(),
  manageSettings: z.boolean(),
  archiveWorkspace: z.boolean(),
  readActivity: z.boolean(),
  manageIntegrations: z.boolean(),
});

export const WorkspaceDtoSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  createdAt: z.number(),
  archived: z.boolean(),
  maxConcurrency: z.number().nullable(),
  retentionDays: z.number().nullable(),
  allowedLabels: z.array(z.string()).nullable(),
  artifactQuotaBytes: z.number().nullable(),
});

export const WorkspaceWithRoleDtoSchema = WorkspaceDtoSchema.extend({
  role: z.union([WorkspaceRoleSchema, z.literal("instance_admin")]),
  capabilities: WorkspaceCapabilitiesDtoSchema,
});

export const ProjectPageDtoSchema = z.object({
  items: z.array(ProjectWithStatusDtoSchema),
  nextCursor: z.string().nullable(),
});

/** Cursor page of workspace-scoped runs (Runs index). */
export const RunPageDtoSchema = z.object({
  items: z.array(RunSummaryDtoSchema),
  nextCursor: z.string().nullable(),
});

export const WorkspaceMemberDtoSchema = z.object({
  workspaceId: z.string(),
  userId: z.string(),
  userName: z.string(),
  role: WorkspaceRoleSchema,
  createdAt: z.number(),
});

export const WorkspaceUsageDtoSchema = z.object({
  workspaceId: z.string(),
  runsTotal: z.number(),
  runsByStatus: z.record(z.string(), z.number()),
  artifactBytes: z.number(),
});

export const MeDtoSchema = z.object({
  authenticated: z.boolean(),
  open: z.boolean(),
  role: z.enum(["admin", "member", "viewer"]),
  // Tolerate unknown permission strings so a newer server adding a permission
  // doesn't fail an older client's response validation.
  permissions: z.array(z.string()),
  id: z.string().optional(),
  name: z.string().optional(),
  email: z.string().optional(),
  locale: UiLocaleSchema.nullable().optional(),
  timezone: z.string().nullable().optional(),
  forcePasswordChange: z.boolean().optional(),
  setupRequired: z.boolean().optional(),
  // MFA. mfaEnabled: user has an active method; mfaRequired: policy covers
  // them; mfaEnrollmentRequired: this session is restricted until they enroll;
  // mfaVerified: this session has fresh MFA (drives step-up).
  mfaEnabled: z.boolean().optional(),
  mfaRequired: z.boolean().optional(),
  mfaEnrollmentRequired: z.boolean().optional(),
  mfaVerified: z.boolean().optional(),
});

export const UserDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.enum(["admin", "member", "viewer"]),
  createdAt: z.number(),
  hasPassword: z.boolean(),
  forcePasswordChange: z.boolean(),
  kind: z.enum(["human", "service"]),
  email: z.string().nullable(),
  workspaceScope: z.string().nullable(),
  // Non-sensitive admin status only — never method secrets/counters.
  mfaEnabled: z.boolean().optional(),
  mfaRequired: z.boolean().optional(),
});

export const UserListDtoSchema = z.array(UserDtoSchema);

export const UserTokenDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.enum(["admin", "member", "viewer"]),
  token: z.string(),
  temporaryPassword: z.string().optional(),
});

// --- MFA ---

/** `POST /api/auth/login` result. A password alone never yields `authenticated`
 * when MFA is required — it returns `mfa_required` with no session. */
export const LoginResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("authenticated"), me: MeDtoSchema }),
  z.object({ status: z.literal("mfa_required"), expiresAt: z.number() }),
  z.object({ status: z.literal("enrollment_required"), me: MeDtoSchema }),
]);

/** `GET /api/auth/options` — the only public auth-capability discovery.
 * Deliberately minimal: it must never leak user counts, config provenance, or
 * whether a given identifier exists. `closed` while auth is disabled or first-run
 * setup is incomplete. Older servers 404; the client treats that as `closed`. */
export const AuthOptionsDtoSchema = z.object({
  registration: z.enum(["closed", "open"]),
});
export type AuthOptionsDto = z.infer<typeof AuthOptionsDtoSchema>;

/** `GET /api/profile/mfa` — non-sensitive status only. */
export const MfaStatusDtoSchema = z.object({
  enabled: z.boolean(),
  kind: z.literal("totp").optional(),
  enrolledAt: z.number().nullable().optional(),
  unusedRecoveryCodes: z.number(),
  /** Whether current policy permits the user disabling their own MFA. */
  canDisable: z.boolean(),
});

/** One-time enrollment secret (`POST /api/profile/mfa/enroll`). Shown once. */
export const MfaEnrollDtoSchema = z.object({
  secret: z.string(),
  uri: z.string(),
});

/** One-time recovery codes (enroll/confirm + regenerate). Shown once. */
export const MfaRecoveryCodesDtoSchema = z.object({
  codes: z.array(z.string()),
});

export type LoginResponse = z.infer<typeof LoginResponseSchema>;
export type MfaStatusDto = z.infer<typeof MfaStatusDtoSchema>;
export type MfaEnrollDto = z.infer<typeof MfaEnrollDtoSchema>;
export type MfaRecoveryCodesDto = z.infer<typeof MfaRecoveryCodesDtoSchema>;

export const ServerConfigDtoSchema = z.object({
  auth: z.object({
    mode: z.enum(["required", "disabled"]),
    configured: z.boolean(),
    open: z.boolean(),
    users: z.number().nullable(),
    mfaPolicy: z.enum(["optional", "required_privileged", "required_all"]).optional(),
    mfaEnrolled: z.number().nullable().optional(),
    mfaHumans: z.number().nullable().optional(),
    registration: z.enum(["closed", "open"]).optional(),
  }),
  security: z.object({
    webhookConfigured: z.boolean(),
    secretKeyConfigured: z.boolean(),
    rateLimitConfigured: z.boolean(),
    rateLimit: z.object({ limit: z.number(), windowMs: z.number() }).optional(),
  }),
  infra: z.object({
    port: z.number(),
    portSource: z.enum(["file", "env"]),
    dataDir: z.string().optional(),
    /** Public base URL; null when unset. Admin-editable runtime knob. */
    externalBaseUrl: z.string().nullable(),
  }),
  runtime: z.object({
    workersMode: z.enum(["in-process", "delegated"]),
    concurrency: z.number(),
    workerProtocol: z.number(),
    logLevel: z.enum(["debug", "info", "warn", "error"]),
  }),
  retention: z.object({
    artifactQuotaBytes: z.number().optional(),
    keepPerProject: z.number().optional(),
    maxAgeDays: z.number().optional(),
    gcAvailable: z.boolean(),
  }),
  ui: z
    .object({
      defaultTheme: z.enum(["light", "dark", "system"]),
      enforceTheme: z.boolean(),
      defaultLocale: UiLocaleSchema,
      defaultTimezone: z.string().nullable().optional(),
    })
    .optional(),
  /** Instance-wide flag: the optional first-run "getting started" wizard has been
   * completed or dismissed. Absent on older servers (treated as false). */
  onboardingDismissed: z.boolean().optional(),
  sources: z
    .object({
      authMode: z.enum(["file", "ui", "env"]),
      mfaPolicy: z.enum(["file", "ui", "env"]).optional(),
      registrationMode: z.enum(["file", "ui", "env"]).optional(),
      logLevel: z.enum(["file", "ui", "env"]),
      concurrency: z.enum(["file", "ui", "env"]),
      rateLimit: z.enum(["file", "ui", "env"]),
      retentionArtifactQuotaBytes: z.enum(["file", "ui", "env"]),
      retentionKeepPerProject: z.enum(["file", "ui", "env"]),
      retentionMaxAgeDays: z.enum(["file", "ui", "env"]),
      theme: z.enum(["file", "ui", "env"]),
      enforceTheme: z.enum(["file", "ui", "env"]),
      defaultLocale: z.enum(["file", "ui", "env"]),
      defaultTimezone: z.enum(["file", "ui", "env"]).optional(),
      externalBaseUrl: z.enum(["file", "ui", "env"]),
    })
    .optional(),
});

/** Outbound proxy admin read — never the password. */
export const OutboundProxyConfigDtoSchema = z.object({
  enabled: z.boolean(),
  url: z.string().nullable(),
  username: z.string().nullable(),
  hasPassword: z.boolean(),
  noProxy: z.array(z.string()),
  source: z.enum(["ui", "file", "default"]),
  configuredRevision: z.number().nullable(),
  activeRevision: z.number().nullable(),
  restartRequired: z.boolean(),
});

/** SMTP/email admin read — never the password. */
export const SmtpConfigDtoSchema = z.object({
  enabled: z.boolean(),
  host: z.string().nullable(),
  port: z.number(),
  tls: z.enum(["starttls", "tls", "none"]),
  username: z.string().nullable(),
  hasPassword: z.boolean(),
  from: z.string().nullable(),
  replyTo: z.string().nullable(),
  externalBaseUrl: z.string().nullable(),
  timeoutMs: z.number(),
  maxAttempts: z.number(),
  rateLimits: z
    .object({
      perUserPerHour: z.number(),
      perWorkspacePerHour: z.number(),
      perInstancePerHour: z.number(),
    })
    .nullable(),
  source: z.enum(["ui", "file", "default"]),
  configuredRevision: z.number().nullable(),
  activeRevision: z.number().nullable(),
});

export const AnnouncementDtoSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  body: z.string(),
  level: z.enum(["info", "warning", "critical"]),
  enabled: z.boolean(),
  dismissible: z.boolean(),
  priority: z.number(),
  targetRoles: z.array(z.enum(["admin", "member", "viewer"])),
  startsAt: z.number().nullable(),
  endsAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  createdBy: z.string(),
  updatedBy: z.string(),
});
export const AnnouncementListDtoSchema = z.array(AnnouncementDtoSchema);

export const OutboundProxyTestResultDtoSchema = z.object({
  success: z.boolean(),
  elapsedMs: z.number(),
  destinationHost: z.string(),
  routed: z.enum(["proxy", "bypass"]),
  category: z.enum(["dns", "connect", "proxy_auth", "tls", "timeout", "destination_status", "other"]).nullable(),
});

export const AuditEventDtoSchema = z.object({
  seq: z.number(),
  at: z.number(),
  actor: z.string(),
  action: z.string(),
  target: z.string(),
  workspaceId: z.string().nullable(),
  details: z.unknown(),
});

export const HealthDtoSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  uptimeMs: z.number(),
  schemaVersion: z.number(),
  serverProtocol: z.number(),
  version: z.string().optional(),
  checks: z.object({ store: z.enum(["ok", "error"]) }),
});

export const ArtifactDtoSchema = z.object({
  runId: z.string(),
  stageId: z.string(),
  name: z.string(),
  sizeBytes: z.number(),
  sha256: z.string(),
  createdAt: z.number(),
});
export const ArtifactListDtoSchema = z.array(ArtifactDtoSchema);

export const TestCaseDtoSchema = z.object({
  name: z.string(),
  classname: z.string().nullable(),
  status: z.enum(["passed", "failed", "skipped", "error"]),
  timeMs: z.number(),
  message: z.string().nullable(),
});

export const TestSuiteDtoSchema = z.object({
  name: z.string(),
  stageId: z.string(),
  artifact: z.string(),
  tests: z.number(),
  failures: z.number(),
  errors: z.number(),
  skipped: z.number(),
  timeMs: z.number(),
  cases: z.array(TestCaseDtoSchema),
});

export const TestResultsDtoSchema = z.object({
  suites: z.array(TestSuiteDtoSchema),
  totals: z.object({ tests: z.number(), failures: z.number(), errors: z.number(), skipped: z.number(), timeMs: z.number() }),
});

export const StorageUsageDtoSchema = z.object({
  artifacts: z.object({ count: z.number(), bytes: z.number() }),
  cache: z.object({ entries: z.number(), bytes: z.number() }),
  quota: z.number().optional(),
});

export const GcReportDtoSchema = z.object({
  prunedRuns: z.number(),
  freedBytes: z.number(),
  runIds: z.array(z.string()),
});

export const MetricsDtoSchema = z.object({
  queue: z.object({ queued: z.number(), running: z.number(), concurrency: z.number() }),
  workers: z.object({
    total: z.number(),
    online: z.number(),
    stale: z.number(),
    draining: z.number(),
    incompatible: z.number(),
    slots: z.object({ total: z.number(), active: z.number(), available: z.number() }).optional(),
    heartbeatAgeMaxMs: z.number().optional(),
  }),
  /** Notification delivery-queue rows by state, when email is enabled. */
  notificationDeliveries: z.record(z.string(), z.number()).optional(),
  /** Closed-but-unsent digest windows. */
  digestBacklog: z.number().optional(),
  /** Outbox lag: unprocessed notification events + the oldest event's age. */
  notificationEventsUnprocessed: z.number().optional(),
  notificationEventsOldestAgeMs: z.number().nullable().optional(),
  /** 1 while the email circuit breaker is open. */
  emailCircuitOpen: z.number().optional(),
  runtime: z
    .object({
      claim: z.object({ count: z.number(), failures: z.number(), busy: z.number(), durationMsSum: z.number() }),
      events: z.object({ appended: z.number() }),
      db: z.object({ writes: z.number(), busy: z.number(), durationMsSum: z.number() }),
      sse: z.object({ connections: z.number() }),
      outbound: z
        .object({
          proxy: z.object({ ok: z.number(), error: z.number() }),
          direct: z.object({ ok: z.number(), error: z.number() }),
          failures: z.record(z.string(), z.number()),
        })
        .optional(),
      /** Self-service registration attempts by outcome. Bounded labels. */
      registration: z
        .object({
          created: z.number(),
          closed: z.number(),
          invalid: z.number(),
          conflict: z.number(),
          limited: z.number(),
          error: z.number(),
        })
        .optional(),
    })
    .optional(),
});

export const MetricsSummaryDtoSchema = z.object({
  windowDays: z.number(),
  successRate: z.number().nullable(),
  avgDurationMs: z.number().nullable(),
  p95DurationMs: z.number().nullable(),
  runs24h: z.number(),
  total: z.number(),
});

export const SearchResultDtoSchema = z.object({
  runs: z.array(RunSummaryDtoSchema),
});

export const WorkerDtoSchema = z.object({
  id: z.string(),
  host: z.string(),
  pid: z.number(),
  concurrency: z.number(),
  active: z.number(),
  labels: z.array(z.string()),
  version: z.string(),
  protocol: z.number(),
  startedAt: z.number(),
  lastSeen: z.number(),
  status: z.enum(["online", "stale", "draining", "incompatible"]),
  identity: z.string().nullable(),
  trusted: z.boolean(),
  trustedLabels: z.array(z.string()),
  // Outbound proxy diagnostics. Null/absent on older workers.
  proxyMode: z.enum(["inherit", "disabled", "custom"]).nullable().optional(),
  proxyRevision: z.number().nullable().optional(),
  /** True when an inheriting worker's active revision is behind the configured one. */
  proxyStale: z.boolean().optional(),
});

/** A server-owned worker identity, without its token. */
export const WorkerIdentityDtoSchema = z.object({
  name: z.string(),
  trustedLabels: z.array(z.string()),
  revoked: z.boolean(),
  createdAt: z.number(),
  lastSeenAt: z.number().nullable(),
});
export const WorkerIdentityListDtoSchema = z.array(WorkerIdentityDtoSchema);

/** A freshly minted/rotated worker enrollment token — shown once. */
export const WorkerIdentityTokenDtoSchema = z.object({
  name: z.string(),
  trustedLabels: z.array(z.string()),
  token: z.string(),
});

export const WorkerDetailDtoSchema = z.object({
  worker: WorkerDtoSchema,
  runs: z.array(RunSummaryDtoSchema),
});

/** Array-valued response bodies, ready to `.parse` a whole list. */
export const WorkerListDtoSchema = z.array(WorkerDtoSchema);
export const AuditLogDtoSchema = z.array(AuditEventDtoSchema);

// ── Source-control provider integration ──

export const ProviderCapabilitiesDtoSchema = z.object({
  commitStatus: z.boolean(),
  richChecks: z.boolean(),
  pullRequestComments: z.boolean(),
  repositoryDiscovery: z.boolean(),
  fileDiscovery: z.boolean(),
  pullRequestDiscovery: z.boolean(),
  memberDiscovery: z.boolean(),
});

export const ExternalIdentityDtoSchema = z.object({
  configId: z.string(),
  provider: z.string(),
  login: z.string(),
  verifiedAt: z.number(),
});
export const ExternalIdentityListDtoSchema = z.array(ExternalIdentityDtoSchema);

export const ProviderDtoSchema = z.object({
  id: z.string(),
  provider: z.string(),
  label: z.string().nullable(),
  displayName: z.string(),
  capabilities: ProviderCapabilitiesDtoSchema,
});
export const ProviderListDtoSchema = z.array(ProviderDtoSchema);

export const ProviderInstallationDtoSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  provider: z.string(),
  configId: z.string(),
  accountLogin: z.string(),
  accountType: z.string(),
  avatarUrl: z.string().nullable(),
  baseUrl: z.string().nullable(),
  state: z.string(),
  permissions: z.record(z.string(), z.string()),
  repositorySelection: z.string(),
  repositoryCount: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastSyncAt: z.number().nullable(),
  autoScanEnabled: z.boolean(),
  pipelinePath: z.string().nullable(),
  lastScanAt: z.number().nullable(),
  discoverPullRequests: z.boolean(),
  syncMembers: z.boolean(),
});
export const ProviderInstallationListDtoSchema = z.array(ProviderInstallationDtoSchema);

export const ProviderRepositoryDtoSchema = z.object({
  providerRepositoryId: z.string(),
  owner: z.string(),
  name: z.string(),
  fullName: z.string(),
  cloneUrl: z.string(),
  webUrl: z.string(),
  defaultBranch: z.string().nullable(),
  visibility: z.string().nullable(),
  archived: z.boolean(),
});
export const ProviderRepositoryPageDtoSchema = z.object({
  items: z.array(ProviderRepositoryDtoSchema),
  nextCursor: z.string().nullable(),
});

export const TriggerPolicyDtoSchema = z.object({
  push: z.object({ branches: z.array(z.string()) }).optional(),
  pullRequest: z.object({ actions: z.array(z.string()) }).optional(),
  tag: z.object({ patterns: z.array(z.string()) }).optional(),
});

export const ProjectRepositoryLinkDtoSchema = z.object({
  projectId: z.string(),
  workspaceId: z.string(),
  installationId: z.string(),
  provider: z.string(),
  avatarUrl: z.string().nullable(),
  providerRepositoryId: z.string(),
  repositoryFullName: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  pipelinePath: z.string(),
  triggers: TriggerPolicyDtoSchema.nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const ProjectRepositoryLinkListDtoSchema = z.array(ProjectRepositoryLinkDtoSchema);

/** Admin-managed provider *app* config. Never carries secret material. */
export const SourceControlProviderConfigDtoSchema = z.object({
  id: z.string(),
  provider: z.string(),
  label: z.string().nullable(),
  displayName: z.string(),
  configured: z.boolean(),
  enabled: z.boolean(),
  appId: z.string().nullable(),
  appSlug: z.string().nullable(),
  clientId: z.string().nullable(),
  baseUrl: z.string().nullable(),
  hasSecret: z.boolean(),
  callbackUrl: z.string().nullable(),
  accountCallbackUrl: z.string().nullable(),
  webhookUrl: z.string().nullable(),
  updatedAt: z.number().nullable(),
});
export const SourceControlProviderConfigListDtoSchema = z.array(SourceControlProviderConfigDtoSchema);

export const SourceControlProviderTestDtoSchema = z.object({
  ok: z.boolean(),
  detail: z.string().nullable(),
});

export const ProviderDeliveryDtoSchema = z.object({
  id: z.string(),
  installationId: z.string().nullable(),
  provider: z.string(),
  providerDeliveryId: z.string(),
  eventType: z.string(),
  signatureValid: z.boolean(),
  status: z.string(),
  receivedAt: z.number(),
  processedAt: z.number().nullable(),
  attemptCount: z.number(),
  lastError: z.string().nullable(),
});
export const ProviderDeliveryListDtoSchema = z.array(ProviderDeliveryDtoSchema);

// --- notifications ---

export const NotificationDtoSchema = z.object({
  id: z.string(),
  category: z.string(),
  eventType: z.string(),
  workspaceId: z.string().nullable(),
  projectId: z.string().nullable(),
  titleKey: z.string(),
  bodyKey: z.string(),
  renderData: z.record(z.string(), z.unknown()),
  severity: z.string(),
  kind: z.string(),
  actionType: z.string().nullable(),
  actionTarget: z.string().nullable(),
  createdAt: z.number(),
  readAt: z.number().nullable(),
  resolvedAt: z.number().nullable(),
  archivedAt: z.number().nullable(),
});
export type NotificationDto = z.infer<typeof NotificationDtoSchema>;

export const NotificationPageDtoSchema = z.object({
  items: z.array(NotificationDtoSchema),
  nextCursor: z.string().nullable(),
});
export type NotificationPageDto = z.infer<typeof NotificationPageDtoSchema>;

export const UnreadCountDtoSchema = z.object({ unread: z.number() });
export type UnreadCountDto = z.infer<typeof UnreadCountDtoSchema>;

export const NotificationPreferenceDtoSchema = z.object({
  workspaceId: z.string(),
  category: z.string(),
  eventType: z.string(),
  inAppMode: z.enum(["default", "enabled", "disabled"]),
  emailMode: z.enum(["default", "immediate", "digest", "off"]),
});
export type NotificationPreferenceDto = z.infer<typeof NotificationPreferenceDtoSchema>;

export const NotificationPreferencesDtoSchema = z.object({
  items: z.array(NotificationPreferenceDtoSchema),
  /** Whether the caller's login email is verified for delivery. */
  emailVerified: z.boolean().optional(),
  /** Whether this server has the email channel configured. */
  emailChannelEnabled: z.boolean().optional(),
});
export type NotificationPreferencesDto = z.infer<typeof NotificationPreferencesDtoSchema>;

export const NotificationSubscriptionDtoSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  resourceType: z.enum(["project", "run"]),
  resourceId: z.string(),
  eventFilter: z.array(z.string()),
  createdAt: z.number(),
});
export type NotificationSubscriptionDto = z.infer<typeof NotificationSubscriptionDtoSchema>;

export const NotificationSubscriptionListDtoSchema = z.array(NotificationSubscriptionDtoSchema);
