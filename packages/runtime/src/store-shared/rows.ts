/**
 * Row-mapping layer shared by the SQLite and PostgreSQL RunStore
 * implementations: snake_case DB rows → the camelCase `*Row` types.
 * Both stores normalize booleans to 0/1 integers and JSON to strings,
 * so a single set of mappers covers both backends.
 */
import { DEFAULT_WORKSPACE_ID } from "../migrations.js";
import type {
  AnnouncementRow,
  AuthChallengeRow,
  ArtifactRow,
  AuditRow,
  CommitRow,
  CredentialRow,
  MfaMethodRow,
  NotificationChannelRow,
  NotificationDeliveryRow,
  NotificationEventRow,
  NotificationPreferenceRow,
  NotificationRow,
  NotificationSubscriptionRow,
  ProjectRepositoryLinkRow,
  ProjectRow,
  ProviderDeliveryRow,
  ProviderInstallationRow,
  ProviderRepositoryRow,
  RunRow,
  SessionRow,
  SourceControlProviderConfigRow,
  StageRow,
  StoredRunEvent,
  UserExternalIdentityRow,
  UserRow,
  WorkerIdentityRow,
  WorkerRow,
  WorkspaceMemberRow,
  WorkspaceRow,
} from "../store.js";

export function num(v: unknown): number {
  return typeof v === "bigint" ? Number(v) : Number(v);
}
export function numOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : num(v);
}
export function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}
/** Parse a JSON string-array column into a string[] (tolerant of null/garbage). */
export function strArray(v: unknown): string[] {
  if (v == null) return [];
  try {
    const parsed: unknown = JSON.parse(String(v));
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}
/** Parse a JSON object column into a plain record (tolerant of null/garbage). */
export function jsonObj(v: unknown): Record<string, unknown> {
  if (v == null) return {};
  try {
    const parsed: unknown = JSON.parse(String(v));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
/** Parse an arbitrary JSON column into a value, or null (tolerant of null/garbage). */
export function jsonOrNull(v: unknown): unknown | null {
  if (v == null) return null;
  try {
    return JSON.parse(String(v));
  } catch {
    return null;
  }
}

/** Map a raw `announcements` row (snake_case, integer booleans) to {@link AnnouncementRow}. */
export function rowToAnnouncement(r: Record<string, unknown>): AnnouncementRow {
  return {
    id: String(r.id),
    title: strOrNull(r.title),
    body: String(r.body),
    level: String(r.level) as AnnouncementRow["level"],
    enabled: num(r.enabled) === 1,
    dismissible: num(r.dismissible) === 1,
    priority: num(r.priority),
    targetRoles: strArray(r.target_roles),
    startsAt: numOrNull(r.starts_at),
    endsAt: numOrNull(r.ends_at),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    createdBy: String(r.created_by),
    updatedBy: String(r.updated_by),
  };
}

export function toRun(r: Record<string, unknown>): RunRow {
  return {
    id: String(r.id),
    pipeline: String(r.pipeline),
    status: String(r.status),
    startedAt: num(r.started_at),
    finishedAt: numOrNull(r.finished_at),
    durationMs: numOrNull(r.duration_ms),
    exitCode: numOrNull(r.exit_code),
    gitBranch: strOrNull(r.git_branch),
    gitSha: strOrNull(r.git_sha),
    projectId: strOrNull(r.project_id),
    runNumber: numOrNull(r.run_number),
    workspaceId: strOrNull(r.workspace_id),
    triggeredBy: strOrNull(r.triggered_by),
    workerId: strOrNull(r.worker_id),
    requiredLabels: strArray(r.required_labels),
    requiredCapabilities: strArray(r.required_capabilities),
    priority: num(r.priority ?? 0),
    preferredLabels: strArray(r.preferred_labels),
    source:
      r.sc_delivery_id != null
        ? {
            provider: String(r.sc_provider ?? ""),
            configId: String(r.sc_config_id ?? r.sc_provider ?? ""),
            repositoryId: String(r.sc_repository_id ?? ""),
            eventType: String(r.sc_event_type ?? ""),
            ref: String(r.sc_ref ?? ""),
            changeNumber: numOrNull(r.sc_change_number),
            deliveryId: String(r.sc_delivery_id),
          }
        : null,
    statusReported: strOrNull(r.sc_status_state),
    checkRunId: strOrNull(r.sc_check_run_id),
    kind: strOrNull(r.kind),
  };
}

export function toProject(r: Record<string, unknown>): ProjectRow {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id ?? DEFAULT_WORKSPACE_ID),
    slug: String(r.slug ?? r.id),
    name: String(r.name),
    repo: String(r.repo),
    branch: strOrNull(r.branch),
    file: String(r.file),
    setup: strOrNull(r.setup),
    schedule: strOrNull(r.schedule),
    archived: num(r.archived ?? 0) === 1,
    createdAt: num(r.created_at),
    requiredLabels: strArray(r.required_labels),
    requiredCapabilities: strArray(r.required_capabilities),
    priority: num(r.priority ?? 0),
    maxConcurrency: numOrNull(r.max_concurrency),
    preferredLabels: strArray(r.preferred_labels),
  };
}

export function toWorkspace(r: Record<string, unknown>): WorkspaceRow {
  return {
    id: String(r.id),
    slug: String(r.slug),
    name: String(r.name),
    createdAt: num(r.created_at),
    archived: num(r.archived ?? 0) === 1,
    maxConcurrency: numOrNull(r.max_concurrency),
    retentionDays: numOrNull(r.retention_days),
    allowedLabels: r.allowed_labels === null || r.allowed_labels === undefined ? null : strArray(r.allowed_labels),
    artifactQuotaBytes: numOrNull(r.artifact_quota_bytes),
  };
}

export function toWorkspaceMember(r: Record<string, unknown>): WorkspaceMemberRow {
  return { workspaceId: String(r.workspace_id), userId: String(r.user_id), role: String(r.role), createdAt: num(r.created_at), managed: num(r.managed ?? 0) === 1 };
}

export function toExternalIdentity(r: Record<string, unknown>): UserExternalIdentityRow {
  return { configId: String(r.config_id), provider: String(r.provider), providerUserId: String(r.provider_user_id), userId: String(r.user_id), login: String(r.login), verifiedAt: num(r.verified_at) };
}

export function toCredential(r: Record<string, unknown>): CredentialRow {
  let labels: string[] | null = null;
  if (r.allowed_worker_labels != null) {
    try {
      const parsed: unknown = JSON.parse(String(r.allowed_worker_labels));
      if (Array.isArray(parsed)) labels = parsed.map((x) => String(x));
    } catch {
      labels = null;
    }
  }
  return {
    id: String(r.id),
    name: String(r.name),
    type: String(r.type),
    scopeKind: String(r.scope_kind),
    scopeRef: strOrNull(r.scope_ref),
    provider: String(r.provider ?? "builtin"),
    valueEnc: strOrNull(r.value_enc),
    providerRef: strOrNull(r.provider_ref),
    allowedWorkerLabels: labels,
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    lastRotatedAt: numOrNull(r.last_rotated_at),
    lastUsedAt: numOrNull(r.last_used_at),
  };
}

export function toProviderInstallation(r: Record<string, unknown>): ProviderInstallationRow {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    provider: String(r.provider),
    configId: strOrNull(r.config_id) ?? String(r.provider),
    providerInstallationId: String(r.provider_installation_id),
    accountId: String(r.account_id),
    accountLogin: String(r.account_login),
    accountType: String(r.account_type),
    baseUrl: strOrNull(r.base_url),
    state: String(r.state),
    permissions: Object.fromEntries(Object.entries(jsonObj(r.permissions_json)).map(([k, v]) => [k, String(v)])),
    repositorySelection: String(r.repository_selection),
    credentialId: strOrNull(r.credential_id),
    webhookSecretCredentialId: strOrNull(r.webhook_secret_credential_id),
    createdBy: strOrNull(r.created_by),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    lastSyncAt: numOrNull(r.last_sync_at),
    autoScanEnabled: num(r.auto_scan_enabled ?? 0) === 1,
    pipelinePath: strOrNull(r.pipeline_path),
    branchFilter: strOrNull(r.branch_filter),
    lastScanAt: numOrNull(r.last_scan_at),
    discoverPullRequests: num(r.discover_pull_requests ?? 0) === 1,
    syncMembers: num(r.sync_members ?? 0) === 1,
    avatarUrl: strOrNull(r.avatar_url),
  };
}

export function toProviderRepository(r: Record<string, unknown>): ProviderRepositoryRow {
  return {
    id: String(r.id),
    installationId: String(r.installation_id),
    providerRepositoryId: String(r.provider_repository_id),
    owner: String(r.owner),
    name: String(r.name),
    fullName: String(r.full_name),
    cloneUrl: String(r.clone_url),
    webUrl: String(r.web_url),
    defaultBranch: strOrNull(r.default_branch),
    visibility: strOrNull(r.visibility),
    archived: num(r.archived ?? 0) === 1,
    metadata: jsonObj(r.metadata_json),
    lastSyncedAt: num(r.last_synced_at),
  };
}

export function toProjectRepositoryLink(r: Record<string, unknown>): ProjectRepositoryLinkRow {
  return {
    projectId: String(r.project_id),
    workspaceId: String(r.workspace_id),
    installationId: String(r.installation_id),
    providerRepositoryId: String(r.provider_repository_id),
    defaultBranch: strOrNull(r.default_branch),
    pipelinePath: String(r.pipeline_path),
    triggers: jsonOrNull(r.triggers_json),
    branch: strOrNull(r.branch),
    managed: num(r.managed ?? 0) === 1,
    lastScanSha: strOrNull(r.last_scan_sha),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  };
}

export function toCommit(r: Record<string, unknown>): CommitRow {
  return {
    providerRepositoryId: String(r.provider_repository_id),
    sha: String(r.sha),
    message: String(r.message),
    authorName: strOrNull(r.author_name),
    authorEmail: strOrNull(r.author_email),
    authoredAt: numOrNull(r.authored_at),
    fetchedAt: num(r.fetched_at),
  };
}

export function toSourceControlProviderConfig(r: Record<string, unknown>): SourceControlProviderConfigRow {
  return {
    id: String(r.id),
    provider: String(r.provider),
    label: strOrNull(r.label),
    enabled: num(r.enabled ?? 0) === 1,
    appId: strOrNull(r.app_id),
    appSlug: strOrNull(r.app_slug),
    clientId: strOrNull(r.client_id),
    baseUrl: strOrNull(r.base_url),
    secretCredentialId: strOrNull(r.secret_credential_id),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  };
}

export function toProviderDelivery(r: Record<string, unknown>): ProviderDeliveryRow {
  return {
    id: String(r.id),
    installationId: strOrNull(r.installation_id),
    provider: String(r.provider),
    providerDeliveryId: String(r.provider_delivery_id),
    eventType: String(r.event_type),
    signatureValid: num(r.signature_valid ?? 0) === 1,
    status: String(r.status),
    receivedAt: num(r.received_at),
    processedAt: numOrNull(r.processed_at),
    attemptCount: num(r.attempt_count ?? 0),
    lastError: strOrNull(r.last_error),
    event: jsonOrNull(r.event_json),
  };
}

export function toUser(r: Record<string, unknown>): UserRow {
  return {
    id: String(r.id),
    name: String(r.name),
    role: String(r.role),
    createdAt: num(r.created_at),
    passwordHash: strOrNull(r.password_hash),
    forcePasswordChange: num(r.force_password_change ?? 0) === 1,
    kind: r.kind === "service" ? "service" : "human",
    email: strOrNull(r.email),
    locale: r.locale === "en" || r.locale === "es" ? r.locale : null,
    workspaceScope: strOrNull(r.workspace_scope),
    emailVerifiedAt: r.email_verified_at == null ? null : num(r.email_verified_at),
    timezone: strOrNull(r.timezone),
    digestHour: r.digest_hour == null ? null : num(r.digest_hour),
  };
}

export function toSession(r: Record<string, unknown>): SessionRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    tokenHash: String(r.token_hash),
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    authMethod: r.auth_method === "password_totp" || r.auth_method === "password_recovery" ? r.auth_method : "password",
    authenticatedAt: num(r.authenticated_at ?? r.created_at),
    mfaVerifiedAt: numOrNull(r.mfa_verified_at),
    mfaEnrollmentRequired: num(r.mfa_enrollment_required ?? 0) === 1,
  };
}

export function toChallenge(r: Record<string, unknown>): AuthChallengeRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    tokenHash: String(r.token_hash),
    kind: r.kind === "email_verify" ? "email_verify" : "login_mfa",
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    failedAttempts: num(r.failed_attempts),
  };
}

export function toMfaMethod(r: Record<string, unknown>): MfaMethodRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    kind: "totp",
    state: r.state === "active" ? "active" : "pending",
    secretEnc: String(r.secret_enc),
    createdAt: num(r.created_at),
    verifiedAt: numOrNull(r.verified_at),
    pendingExpiresAt: numOrNull(r.pending_expires_at),
    lastUsedCounter: numOrNull(r.last_used_counter),
  };
}

export function toAudit(r: Record<string, unknown>): AuditRow {
  let details: unknown = null;
  if (r.details != null) {
    try {
      details = JSON.parse(String(r.details));
    } catch {
      details = String(r.details);
    }
  }
  return { seq: num(r.seq), at: num(r.at), actor: String(r.actor), action: String(r.action), target: String(r.target), workspaceId: strOrNull(r.workspace_id), details };
}

export function toNotificationEvent(r: Record<string, unknown>): NotificationEventRow {
  return {
    id: String(r.id),
    workspaceId: strOrNull(r.workspace_id),
    projectId: strOrNull(r.project_id),
    eventType: String(r.event_type),
    category: String(r.category),
    severity: String(r.severity),
    kind: String(r.kind),
    sourceType: String(r.source_type),
    sourceId: String(r.source_id),
    actorId: strOrNull(r.actor_id),
    occurredAt: num(r.occurred_at),
    dedupeKey: String(r.dedupe_key),
    payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
    processedAt: r.processed_at === null ? null : num(r.processed_at),
    processingAttempts: num(r.processing_attempts),
    lastError: strOrNull(r.last_error),
  };
}

export function toNotification(r: Record<string, unknown>): NotificationRow {
  return {
    id: String(r.id),
    eventId: String(r.event_id),
    userId: String(r.user_id),
    workspaceId: strOrNull(r.workspace_id),
    projectId: strOrNull(r.project_id),
    titleKey: String(r.title_key),
    bodyKey: String(r.body_key),
    renderData: JSON.parse(String(r.render_data_json)) as Record<string, unknown>,
    severity: String(r.severity),
    kind: String(r.kind),
    actionType: strOrNull(r.action_type),
    actionTarget: strOrNull(r.action_target),
    createdAt: num(r.created_at),
    readAt: r.read_at === null ? null : num(r.read_at),
    resolvedAt: r.resolved_at === null ? null : num(r.resolved_at),
    archivedAt: r.archived_at === null ? null : num(r.archived_at),
    expiresAt: r.expires_at === null ? null : num(r.expires_at),
  };
}

export function toNotificationPreference(r: Record<string, unknown>): NotificationPreferenceRow {
  return {
    userId: String(r.user_id),
    workspaceId: String(r.workspace_id),
    category: String(r.category),
    eventType: String(r.event_type),
    inAppMode: String(r.in_app_mode),
    emailMode: String(r.email_mode),
    updatedAt: num(r.updated_at),
  };
}

export function toNotificationDelivery(r: Record<string, unknown>): NotificationDeliveryRow {
  return {
    id: String(r.id),
    notificationId: String(r.notification_id),
    channel: String(r.channel),
    destinationRef: strOrNull(r.destination_ref),
    state: String(r.state) as NotificationDeliveryRow["state"],
    idempotencyKey: String(r.idempotency_key),
    scheduledAt: num(r.scheduled_at),
    claimedAt: r.claimed_at == null ? null : num(r.claimed_at),
    claimedBy: strOrNull(r.claimed_by),
    leaseExpiresAt: r.lease_expires_at == null ? null : num(r.lease_expires_at),
    attemptCount: num(r.attempt_count),
    lastAttemptAt: r.last_attempt_at == null ? null : num(r.last_attempt_at),
    deliveredAt: r.delivered_at == null ? null : num(r.delivered_at),
    providerMessageId: strOrNull(r.provider_message_id),
    lastErrorCode: strOrNull(r.last_error_code),
    lastError: strOrNull(r.last_error),
  };
}

export function toNotificationChannel(r: Record<string, unknown>): NotificationChannelRow {
  let events: string[] = [];
  try {
    const parsed = JSON.parse(String(r.events_json));
    if (Array.isArray(parsed)) events = parsed.map(String);
  } catch {
    // Malformed filter behaves as "all events".
  }
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    name: String(r.name),
    format: r.format === "slack" || r.format === "teams" ? r.format : "generic",
    urlEnc: String(r.url_enc),
    events,
    enabled: num(r.enabled) === 1,
    createdAt: num(r.created_at),
    lastDeliveryAt: r.last_delivery_at == null ? null : num(r.last_delivery_at),
    lastError: strOrNull(r.last_error),
  };
}

export function toNotificationSubscription(r: Record<string, unknown>): NotificationSubscriptionRow {
  let eventFilter: string[] = [];
  try {
    const parsed = JSON.parse(String(r.event_filter_json));
    if (Array.isArray(parsed)) eventFilter = parsed.map(String);
  } catch {
    // Malformed filter behaves as "all events".
  }
  return {
    id: String(r.id),
    userId: String(r.user_id),
    workspaceId: String(r.workspace_id),
    resourceType: String(r.resource_type),
    resourceId: String(r.resource_id),
    eventFilter,
    createdAt: num(r.created_at),
  };
}

export function toWorker(r: Record<string, unknown>): WorkerRow {
  let labels: string[] = [];
  try {
    const parsed = JSON.parse(String(r.labels));
    if (Array.isArray(parsed)) labels = parsed.map(String);
  } catch {
    /* tolerate a bad labels blob */
  }
  return {
    id: String(r.id),
    host: String(r.host),
    pid: num(r.pid),
    concurrency: num(r.concurrency),
    labels,
    capabilities: strArray(r.capabilities),
    version: String(r.version),
    protocol: num(r.protocol),
    startedAt: num(r.started_at),
    lastSeen: num(r.last_seen),
    active: num(r.active),
    draining: num(r.draining) === 1,
    identity: r.identity === null || r.identity === undefined ? null : String(r.identity),
    trusted: num(r.trusted) === 1,
    trustedLabels: strArray(r.trusted_labels),
    proxyMode: r.proxy_mode === null || r.proxy_mode === undefined ? null : (String(r.proxy_mode) as "inherit" | "disabled" | "custom"),
    proxyRevision: r.proxy_revision === null || r.proxy_revision === undefined ? null : num(r.proxy_revision),
  };
}

export function toWorkerIdentity(r: Record<string, unknown>): WorkerIdentityRow {
  return {
    name: String(r.name),
    trustedLabels: strArray(r.trusted_labels),
    revoked: num(r.revoked) === 1,
    createdAt: num(r.created_at),
    lastSeenAt: r.last_seen_at === null || r.last_seen_at === undefined ? null : num(r.last_seen_at),
  };
}

export function toArtifact(r: Record<string, unknown>): ArtifactRow {
  return {
    runId: String(r.run_id),
    stageId: String(r.stage_id),
    name: String(r.name),
    sizeBytes: num(r.size_bytes),
    sha256: String(r.sha256),
    createdAt: num(r.created_at),
  };
}

export function toStoredEvent(r: Record<string, unknown>): StoredRunEvent {
  let payload: unknown = null;
  try {
    payload = JSON.parse(String(r.payload));
  } catch {
    /* leave null on corrupt payload */
  }
  return {
    runId: String(r.run_id),
    sequence: num(r.sequence),
    type: String(r.type),
    emittedAt: num(r.emitted_at),
    workerId: strOrNull(r.worker_id),
    payload,
  };
}

export function toStage(r: Record<string, unknown>): StageRow {
  return {
    runId: String(r.run_id),
    stageId: String(r.stage_id),
    name: String(r.name),
    status: String(r.status),
    durationMs: num(r.duration_ms),
    attempts: num(r.attempts),
    orderIndex: num(r.order_index),
    startedAt: r.started_at == null ? 0 : num(r.started_at),
    finishedAt: r.finished_at == null ? 0 : num(r.finished_at),
  };
}
