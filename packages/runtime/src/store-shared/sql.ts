/**
 * SQL statements shared by the SQLite and PostgreSQL stores. Statements are
 * written in SQLite's `?` placeholder style; `toDollar` mechanically rewrites
 * them to PostgreSQL's `$1..$N` style, and `PG_SQL` holds the pre-rendered
 * translations keyed identically to `SQL`.
 */
/** The full users column list read back by user lookups. */
const USER_COLS =
  "id, name, role, created_at, password_hash, force_password_change, kind, email, locale, workspace_scope, email_verified_at, timezone, digest_hour";

export const SQL = {
  // ------------------------------------------------------------------
  // runs / queue / run-events domain
  // ------------------------------------------------------------------
  startRun: `INSERT INTO runs (id, pipeline, status, started_at, git_branch, git_sha, project_id, workspace_id, triggered_by)
     VALUES (?, ?, 'running', ?, ?, ?, ?, (SELECT workspace_id FROM projects WHERE id = ?), ?)
     ON CONFLICT (id) DO UPDATE SET
       status = 'running',
       pipeline = excluded.pipeline,
       started_at = excluded.started_at,
       git_branch = COALESCE(excluded.git_branch, runs.git_branch),
       git_sha = COALESCE(excluded.git_sha, runs.git_sha),
       project_id = COALESCE(excluded.project_id, runs.project_id),
       workspace_id = COALESCE(runs.workspace_id, excluded.workspace_id),
       triggered_by = COALESCE(excluded.triggered_by, runs.triggered_by)`,
  /** Atomically claim the next per-project run number (UPDATE … RETURNING takes a row lock). */
  claimRunNumber: "UPDATE projects SET run_counter = run_counter + 1 WHERE id = ? RETURNING run_counter",
  enqueueRun: `INSERT INTO runs (id, pipeline, status, started_at, project_id, run_number, workspace_id, triggered_by, required_labels, required_capabilities, priority, preferred_labels, kind, git_branch, git_sha, sc_provider, sc_config_id, sc_repository_id, sc_event_type, sc_ref, sc_change_number, sc_delivery_id)
     VALUES (?, ?, 'queued', ?, ?, ?, (SELECT workspace_id FROM projects WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  getRunByDeliveryId: "SELECT * FROM runs WHERE sc_delivery_id = ? ORDER BY started_at DESC LIMIT 1",
  setRunCheckReported: "UPDATE runs SET sc_check_run_id = ?, sc_status_state = ? WHERE id = ?",
  setRunStatusReported: "UPDATE runs SET sc_status_state = ? WHERE id = ?",
  listRunsNeedingStatusReport: `SELECT * FROM runs
     WHERE sc_delivery_id IS NOT NULL AND started_at > ? AND (sc_status_state IS NULL OR sc_status_state = 'running')
     ORDER BY started_at ASC LIMIT ?`,
  requeueRun: "UPDATE runs SET status = 'queued', finished_at = NULL, duration_ms = NULL, exit_code = NULL WHERE id = ?",
  pendingRuns: "SELECT id, project_id FROM runs WHERE status IN ('queued', 'running') AND project_id IS NOT NULL ORDER BY started_at ASC",
  heartbeatRun: "UPDATE runs SET leased_until = ? WHERE id = ? AND worker_id = ? AND status = 'running'",
  reapExpiredRuns:
    "UPDATE runs SET status = 'queued', worker_id = NULL, leased_until = NULL WHERE status = 'running' AND project_id IS NOT NULL AND (leased_until IS NULL OR leased_until < ?)",
  countQueued: "SELECT COUNT(*) AS n FROM runs WHERE status = 'queued'",
  listQueuedRunsWithRouting: "SELECT * FROM runs WHERE status = 'queued' AND project_id IS NOT NULL ORDER BY started_at ASC",
  queuePosition: "SELECT COUNT(*) AS n FROM runs WHERE status = 'queued' AND started_at <= (SELECT started_at FROM runs WHERE id = ?)",
  // requestCancel runs these inside the per-store write transaction.
  getRunStatus: "SELECT status FROM runs WHERE id = ?",
  cancelQueuedRun:
    "UPDATE runs SET status = 'cancelled', cancel_requested = 1, finished_at = ?, duration_ms = 0, exit_code = 130, worker_id = NULL, leased_until = NULL WHERE id = ?",
  markCancelRequested: "UPDATE runs SET cancel_requested = 1 WHERE id = ?",
  getCancelRequested: "SELECT cancel_requested FROM runs WHERE id = ?",
  // SQLite append only; the PostgreSQL store wraps the insert in a pg_notify CTE.
  appendRunEvent: `INSERT INTO run_events (run_id, sequence, type, emitted_at, worker_id, payload)
     VALUES (?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM run_events WHERE run_id = ?), ?, ?, ?, ?)`,
  getRunEvents: "SELECT * FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?",
  lastEventSequence: "SELECT COALESCE(MAX(sequence), 0) AS n FROM run_events WHERE run_id = ?",
  saveRunPlan: "INSERT INTO run_plans (run_id, plan) VALUES (?, ?) ON CONFLICT (run_id) DO UPDATE SET plan = excluded.plan",
  getRunPlan: "SELECT plan FROM run_plans WHERE run_id = ?",
  finishRun: "UPDATE runs SET status = ?, exit_code = ?, finished_at = ?, duration_ms = ?, leased_until = NULL WHERE id = ?",
  addStage:
    "INSERT INTO stages (run_id, stage_id, name, status, duration_ms, attempts, order_index, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  listRuns: "SELECT * FROM runs ORDER BY started_at DESC LIMIT ?",
  getRun: "SELECT * FROM runs WHERE id = ?",
  getRunByProjectNumber: "SELECT * FROM runs WHERE project_id = ? AND run_number = ?",
  getStages: "SELECT * FROM stages WHERE run_id = ? ORDER BY order_index",
  latestRunId: "SELECT id FROM runs ORDER BY started_at DESC LIMIT 1",
  listProjectRuns: "SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?",
  listRunsByWorker: "SELECT * FROM runs WHERE worker_id = ? ORDER BY started_at DESC LIMIT ?",
  /** The aggregate half of summarizeRuns; the p95 query stays per-store (MAX/CAST vs GREATEST/FLOOR). */
  summarizeRunsAgg: `SELECT COUNT(*) AS total,
       SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
       AVG(CASE WHEN status IN ('success', 'failed') AND duration_ms IS NOT NULL THEN duration_ms END) AS avg_dur
     FROM runs WHERE started_at >= ?`,
  /** Integer division truncates identically in SQLite and PostgreSQL (started_at is a positive epoch-ms integer). */
  summarizeRunsDaily: `SELECT (started_at / 86400000) AS day,
       COUNT(*) AS total,
       SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
     FROM runs WHERE started_at >= ? GROUP BY day ORDER BY day`,
  gcInventory: `SELECT r.id, r.project_id, r.workspace_id, r.status, r.started_at, r.finished_at, COALESCE(SUM(a.size_bytes), 0) AS bytes
     FROM runs r LEFT JOIN artifacts a ON a.run_id = r.id
     GROUP BY r.id ORDER BY r.started_at ASC`,
  // ------------------------------------------------------------------
  // workspaces / members / projects / project config versions domain
  // ------------------------------------------------------------------
  addProject:
    "INSERT INTO projects (id, workspace_id, slug, name, repo, branch, file, setup, schedule, archived, created_at, required_labels, required_capabilities, priority, max_concurrency, preferred_labels) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  updateProject:
    "UPDATE projects SET name = ?, repo = ?, branch = ?, file = ?, setup = ?, schedule = ?, required_labels = ?, required_capabilities = ?, priority = ?, max_concurrency = ?, preferred_labels = ? WHERE id = ?",
  setProjectArchived: "UPDATE projects SET archived = ? WHERE id = ?",
  // deleteProject removes the project's scoped credentials first.
  deleteProjectCredentials: "DELETE FROM credentials WHERE scope_kind = 'project' AND scope_ref = ?",
  deleteProject: "DELETE FROM projects WHERE id = ?",
  listProjects: "SELECT * FROM projects ORDER BY created_at DESC",
  getProject: "SELECT * FROM projects WHERE id = ?",
  getProjectBySlug: "SELECT * FROM projects WHERE workspace_id = ? AND slug = ?",
  addProjectConfigVersion: "INSERT INTO project_config_versions (project_id, workspace_id, at, actor, config) VALUES (?, ?, ?, ?, ?)",
  getProjectConfigVersion: "SELECT * FROM project_config_versions WHERE seq = ?",
  reassignRunsProject: "UPDATE runs SET project_id = ? WHERE project_id = ?",
  addWorkspace: "INSERT INTO workspaces (id, slug, name, created_at, archived) VALUES (?, ?, ?, ?, 0)",
  updateWorkspace: "UPDATE workspaces SET name = ?, max_concurrency = ?, retention_days = ?, allowed_labels = ?, artifact_quota_bytes = ? WHERE id = ?",
  setWorkspaceArchived: "UPDATE workspaces SET archived = ? WHERE id = ?",
  listWorkspaces: "SELECT * FROM workspaces ORDER BY created_at ASC",
  getWorkspace: "SELECT * FROM workspaces WHERE id = ?",
  getWorkspaceBySlug: "SELECT * FROM workspaces WHERE slug = ?",
  listWorkspacesForUser:
    "SELECT w.* FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id WHERE m.user_id = ? ORDER BY w.created_at ASC",
  setWorkspaceMember:
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at, managed) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, managed = excluded.managed",
  removeWorkspaceMember: "DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?",
  listWorkspaceMembers: "SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY created_at ASC",
  getWorkspaceMember: "SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?",
  /** COUNT(*) is bigint in PostgreSQL either way; both stores coerce via num(). */
  workspaceRunsByStatus: "SELECT status, COUNT(*) AS n FROM runs WHERE workspace_id = ? GROUP BY status",
  workspaceArtifactBytes:
    "SELECT COALESCE(SUM(a.size_bytes), 0) AS b FROM artifacts a JOIN runs r ON a.run_id = r.id WHERE r.workspace_id = ?",
  // ------------------------------------------------------------------
  // users / sessions / MFA / login challenges / external identities domain
  // ------------------------------------------------------------------
  addUser:
    "INSERT INTO users (id, name, token_hash, password_hash, force_password_change, role, created_at, kind, email, locale, workspace_scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  getUser: `SELECT ${USER_COLS} FROM users WHERE id = ?`,
  getUserByEmail: `SELECT ${USER_COLS} FROM users WHERE email IS NOT NULL AND lower(email) = lower(?)`,
  getUserByName: `SELECT ${USER_COLS} FROM users WHERE lower(name) = lower(?)`,
  getUserByTokenHash: `SELECT ${USER_COLS} FROM users WHERE token_hash = ?`,
  getUserBySessionTokenHash: `SELECT u.id, u.name, u.role, u.created_at, u.password_hash, u.force_password_change, u.kind, u.email, u.locale, u.workspace_scope
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  listUsers: `SELECT ${USER_COLS} FROM users ORDER BY created_at ASC`,
  countUsers: "SELECT COUNT(*) AS n FROM users",
  setUserName: "UPDATE users SET name = ? WHERE id = ?",
  // A changed address is no longer the verified one.
  setUserEmail: "UPDATE users SET email = ?, email_verified_at = NULL WHERE id = ?",
  setUserEmailVerifiedAt: "UPDATE users SET email_verified_at = ? WHERE id = ?",
  setUserDigestSettings: "UPDATE users SET timezone = ?, digest_hour = ? WHERE id = ?",
  setUserLocale: "UPDATE users SET locale = ? WHERE id = ?",
  setUserRole: "UPDATE users SET role = ? WHERE id = ?",
  setUserTokenHash: "UPDATE users SET token_hash = ? WHERE id = ?",
  setUserPassword: "UPDATE users SET password_hash = ?, force_password_change = ? WHERE id = ?",
  // deleteUser purge: notification tables have no user FK, so both stores delete
  // personal notification data explicitly inside their delete-user transaction.
  deleteUserNotificationDeliveries: "DELETE FROM notification_deliveries WHERE notification_id IN (SELECT id FROM notifications WHERE user_id = ?)",
  deleteUserNotificationDeliveriesByKey: "DELETE FROM notification_deliveries WHERE idempotency_key LIKE ? || ':%'",
  deleteUserDigestItems: "DELETE FROM notification_digest_items WHERE digest_key LIKE ? || ':%'",
  deleteUserNotifications: "DELETE FROM notifications WHERE user_id = ?",
  deleteUserNotificationPreferences: "DELETE FROM notification_preferences WHERE user_id = ?",
  deleteUserNotificationSubscriptions: "DELETE FROM notification_subscriptions WHERE user_id = ?",
  deleteUserRow: "DELETE FROM users WHERE id = ?",
  addSession: `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, auth_method, authenticated_at, mfa_verified_at, mfa_enrollment_required)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  getSessionByTokenHash: "SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?",
  deleteSession: "DELETE FROM sessions WHERE id = ?",
  deleteSessionByTokenHash: "DELETE FROM sessions WHERE token_hash = ?",
  deleteUserSessions: "DELETE FROM sessions WHERE user_id = ?",
  deleteExpiredSessions: "DELETE FROM sessions WHERE expires_at <= ?",
  refreshSessionAssurance: "UPDATE sessions SET auth_method = ?, mfa_verified_at = ?, token_hash = ?, mfa_enrollment_required = 0 WHERE id = ?",
  clearSessionEnrollmentRequired: "UPDATE sessions SET mfa_enrollment_required = 0 WHERE id = ?",
  getMfaMethod: "SELECT * FROM user_mfa_methods WHERE user_id = ?",
  createMfaMethod: `INSERT INTO user_mfa_methods (id, user_id, kind, state, secret_enc, created_at, verified_at, pending_expires_at, last_used_counter)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  activateMfaMethod: "UPDATE user_mfa_methods SET state = 'active', verified_at = ?, pending_expires_at = NULL WHERE id = ? AND state = 'pending'",
  advanceTotpCounter: "UPDATE user_mfa_methods SET last_used_counter = ? WHERE id = ? AND (last_used_counter IS NULL OR last_used_counter < ?)",
  deleteMfaMethods: "DELETE FROM user_mfa_methods WHERE user_id = ?",
  deleteExpiredPendingMethods: "DELETE FROM user_mfa_methods WHERE state = 'pending' AND pending_expires_at IS NOT NULL AND pending_expires_at <= ?",
  listActiveMfaSecrets: "SELECT id, secret_enc FROM user_mfa_methods WHERE state = 'active'",
  setMfaSecret: "UPDATE user_mfa_methods SET secret_enc = ? WHERE id = ?",
  // addRecoveryCodes runs this per hash inside the per-store transaction.
  insertRecoveryCode: "INSERT INTO user_mfa_recovery_codes (id, user_id, code_hash, created_at, used_at) VALUES (?, ?, ?, ?, NULL)",
  deleteRecoveryCodes: "DELETE FROM user_mfa_recovery_codes WHERE user_id = ?",
  consumeRecoveryCode: "UPDATE user_mfa_recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
  countUnusedRecoveryCodes: "SELECT COUNT(*) AS n FROM user_mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL",
  // createLoginChallenge runs these inside the per-store transaction: a new
  // challenge replaces any prior one of the same kind for the user (an
  // email-verify code must not cancel a pending MFA login, or vice versa).
  deleteUserChallengesOfKind: "DELETE FROM auth_challenges WHERE user_id = ? AND kind = ?",
  insertChallenge: "INSERT INTO auth_challenges (id, user_id, token_hash, kind, created_at, expires_at, failed_attempts) VALUES (?, ?, ?, ?, ?, ?, ?)",
  getLoginChallenge: "SELECT * FROM auth_challenges WHERE token_hash = ? AND expires_at > ?",
  getUserChallenge: "SELECT * FROM auth_challenges WHERE user_id = ? AND kind = ? AND expires_at > ?",
  bumpChallengeAttempts: "UPDATE auth_challenges SET failed_attempts = failed_attempts + 1 WHERE id = ? RETURNING failed_attempts",
  deleteChallenge: "DELETE FROM auth_challenges WHERE id = ?",
  deleteUserChallenges: "DELETE FROM auth_challenges WHERE user_id = ?",
  deleteExpiredChallenges: "DELETE FROM auth_challenges WHERE expires_at <= ?",
  // upsertExternalIdentity clears any prior identity the user held for the
  // config, then claims the provider id (reassigning it if a re-verified user
  // proves ownership).
  clearExternalIdentityForUser: "DELETE FROM user_external_identities WHERE config_id = ? AND user_id = ?",
  upsertExternalIdentity:
    "INSERT INTO user_external_identities (config_id, provider, provider_user_id, user_id, login, verified_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (config_id, provider_user_id) DO UPDATE SET user_id = excluded.user_id, login = excluded.login, verified_at = excluded.verified_at",
  findUserByExternalIdentity: "SELECT * FROM user_external_identities WHERE config_id = ? AND provider_user_id = ?",
  listExternalIdentitiesForUser: "SELECT * FROM user_external_identities WHERE user_id = ? ORDER BY config_id ASC",
  deleteExternalIdentity: "DELETE FROM user_external_identities WHERE user_id = ? AND config_id = ?",
  // ------------------------------------------------------------------
  // credentials / workers / worker-identities / meta / artifacts / audit /
  // smtp + outbound-proxy config / announcements domain
  // ------------------------------------------------------------------
  createCredential: `INSERT INTO credentials
     (id, name, type, scope_kind, scope_ref, provider, value_enc, provider_ref, allowed_worker_labels, created_at, updated_at, last_rotated_at, last_used_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  updateCredentialValue: "UPDATE credentials SET value_enc = ?, updated_at = ?, last_rotated_at = ? WHERE id = ?",
  listCredentialsScoped: "SELECT * FROM credentials WHERE scope_kind = ? AND COALESCE(scope_ref, '') = COALESCE(?, '') ORDER BY name ASC",
  listCredentialsAll: "SELECT * FROM credentials ORDER BY scope_kind ASC, name ASC",
  getCredential: "SELECT * FROM credentials WHERE id = ?",
  getCredentialByName: "SELECT * FROM credentials WHERE scope_kind = ? AND COALESCE(scope_ref, '') = COALESCE(?, '') AND name = ?",
  setCredentialWorkerLabels: "UPDATE credentials SET allowed_worker_labels = ?, updated_at = ? WHERE id = ?",
  reencryptCredentialValue: "UPDATE credentials SET value_enc = ? WHERE id = ?",
  deleteCredential: "DELETE FROM credentials WHERE id = ?",
  touchCredentialUse: "UPDATE credentials SET last_used_at = ? WHERE id = ?",
  registerWorker: `INSERT INTO workers (id, host, pid, concurrency, labels, capabilities, version, protocol, started_at, last_seen, active, draining, identity, trusted, trusted_labels, proxy_mode, proxy_revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       host = excluded.host, pid = excluded.pid, concurrency = excluded.concurrency,
       labels = excluded.labels, capabilities = excluded.capabilities, version = excluded.version, protocol = excluded.protocol,
       started_at = excluded.started_at, last_seen = excluded.last_seen, active = 0, draining = 0,
       identity = excluded.identity, trusted = excluded.trusted, trusted_labels = excluded.trusted_labels,
       proxy_mode = excluded.proxy_mode, proxy_revision = excluded.proxy_revision`,
  heartbeatWorker: "UPDATE workers SET active = ?, last_seen = ? WHERE id = ?",
  listWorkers: "SELECT * FROM workers ORDER BY started_at ASC",
  setWorkerDraining: "UPDATE workers SET draining = ? WHERE id = ?",
  getWorkerDraining: "SELECT draining FROM workers WHERE id = ?",
  removeWorker: "DELETE FROM workers WHERE id = ?",
  upsertWorkerIdentity: `INSERT INTO worker_identities (name, token_hash, trusted_labels, revoked, created_at, last_seen_at)
     VALUES (?, ?, ?, 0, ?, NULL)
     ON CONFLICT (name) DO UPDATE SET token_hash = excluded.token_hash, trusted_labels = excluded.trusted_labels, revoked = 0`,
  // verifyWorkerIdentity reads then (on match) touches last_seen inside the method.
  getWorkerIdentityForVerify: "SELECT name, token_hash, trusted_labels, revoked FROM worker_identities WHERE name = ?",
  touchWorkerIdentitySeen: "UPDATE worker_identities SET last_seen_at = ? WHERE name = ?",
  getWorkerIdentity: "SELECT name, trusted_labels, revoked, created_at, last_seen_at FROM worker_identities WHERE name = ?",
  listWorkerIdentities: "SELECT name, trusted_labels, revoked, created_at, last_seen_at FROM worker_identities ORDER BY created_at ASC",
  setWorkerIdentityTrustedLabels: "UPDATE worker_identities SET trusted_labels = ? WHERE name = ?",
  rotateWorkerIdentityToken: "UPDATE worker_identities SET token_hash = ?, revoked = 0 WHERE name = ?",
  setWorkerIdentityRevoked: "UPDATE worker_identities SET revoked = ? WHERE name = ?",
  deleteWorkerIdentity: "DELETE FROM worker_identities WHERE name = ?",
  getMeta: "SELECT value FROM meta WHERE key = ?",
  setMeta: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  deleteMeta: "DELETE FROM meta WHERE key = ?",
  // The proxy/smtp singletons share only the statement text; each store maps the
  // row to its typed config object inline.
  getOutboundProxy: "SELECT * FROM outbound_proxy WHERE id = 'default'",
  putOutboundProxy: `INSERT INTO outbound_proxy (id, enabled, url, username, password_enc, no_proxy, source, revision, updated_at, updated_by)
     VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, url = excluded.url, username = excluded.username,
       password_enc = excluded.password_enc, no_proxy = excluded.no_proxy, source = excluded.source,
       revision = excluded.revision, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  getSmtpConfig: "SELECT * FROM smtp_config WHERE id = 'default'",
  putSmtpConfig: `INSERT INTO smtp_config (id, enabled, host, port, tls, username, password_enc, from_address, reply_to,
       external_base_url, timeout_ms, max_attempts, rate_limits_json, source, revision, updated_at, updated_by)
     VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, host = excluded.host, port = excluded.port,
       tls = excluded.tls, username = excluded.username, password_enc = excluded.password_enc,
       from_address = excluded.from_address, reply_to = excluded.reply_to, external_base_url = excluded.external_base_url,
       timeout_ms = excluded.timeout_ms, max_attempts = excluded.max_attempts, rate_limits_json = excluded.rate_limits_json,
       source = excluded.source, revision = excluded.revision, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  listAnnouncements: "SELECT * FROM announcements ORDER BY priority DESC, created_at DESC, id DESC",
  // The `now` bound is passed twice (start/end windows); PG threads two params.
  listActiveAnnouncements: `SELECT * FROM announcements
     WHERE enabled = 1
       AND (starts_at IS NULL OR starts_at <= ?)
       AND (ends_at IS NULL OR ends_at >= ?)
     ORDER BY priority DESC, created_at DESC, id DESC`,
  getAnnouncement: "SELECT * FROM announcements WHERE id = ?",
  insertAnnouncement: `INSERT INTO announcements (id, title, body, level, enabled, dismissible, priority, target_roles, starts_at, ends_at, created_at, updated_at, created_by, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  updateAnnouncement: `UPDATE announcements SET title = ?, body = ?, level = ?, enabled = ?, dismissible = ?, priority = ?, target_roles = ?, starts_at = ?, ends_at = ?, updated_at = ?, updated_by = ?
     WHERE id = ?`,
  deleteAnnouncement: "DELETE FROM announcements WHERE id = ?",
  addArtifact: `INSERT INTO artifacts (run_id, stage_id, name, size_bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (run_id, name) DO UPDATE SET stage_id = excluded.stage_id, size_bytes = excluded.size_bytes, sha256 = excluded.sha256, created_at = excluded.created_at`,
  listArtifacts: "SELECT * FROM artifacts WHERE run_id = ? ORDER BY name ASC",
  artifactUsage: "SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes FROM artifacts",
  appendAudit: "INSERT INTO audit (at, actor, action, target, workspace_id, details) VALUES (?, ?, ?, ?, ?, ?)",
  // listAudit stays per-store: it builds a dynamic WHERE from optional filters.
  // ------------------------------------------------------------------
  // notifications: outbox events / notifications / preferences /
  // subscriptions / deliveries / digests / channels domain
  // ------------------------------------------------------------------
  // Per-store leftovers: insertNotifications (SQLite lists read_at/resolved_at/
  // archived_at columns as NULL literals; PG omits them), listNotifications /
  // updateNotification / listNotificationSubscriptions /
  // listNotificationDeliveriesAdmin / updateNotificationChannel (dynamic
  // WHERE/SET), markNotificationsRead by-id (`id IN (…)` vs `id = ANY($n)`),
  // claimDueNotificationDeliveries (PG FOR UPDATE SKIP LOCKED), and the digest
  // window queries (substr/CAST vs split_part::bigint).
  insertNotificationEvent: `INSERT INTO notification_events (id, workspace_id, project_id, event_type, category, severity, kind, source_type, source_id, actor_id, occurred_at, dedupe_key, payload_json, processed_at, processing_attempts, last_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)
     ON CONFLICT (dedupe_key) DO NOTHING`,
  listUnprocessedNotificationEvents: "SELECT * FROM notification_events WHERE processed_at IS NULL AND processing_attempts < 5 ORDER BY occurred_at ASC LIMIT ?",
  markNotificationEventFailed: "UPDATE notification_events SET processing_attempts = processing_attempts + 1, last_error = ? WHERE id = ?",
  markNotificationEventProcessed: "UPDATE notification_events SET processed_at = ?, last_error = NULL WHERE id = ?",
  countUnreadNotifications: "SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL AND archived_at IS NULL",
  getNotification: "SELECT * FROM notifications WHERE id = ?",
  markNotificationsReadAll: "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL",
  listNotificationPreferencesByUserWorkspace: "SELECT * FROM notification_preferences WHERE user_id = ? AND workspace_id = ?",
  listNotificationPreferencesByUser: "SELECT * FROM notification_preferences WHERE user_id = ?",
  // replaceNotificationPreferences runs these in the per-store write transaction.
  deleteNotificationPreferencesByUserWorkspace: "DELETE FROM notification_preferences WHERE user_id = ? AND workspace_id = ?",
  insertNotificationPreference: "INSERT INTO notification_preferences (user_id, workspace_id, category, event_type, in_app_mode, email_mode, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  insertNotificationSubscription: `INSERT INTO notification_subscriptions (id, user_id, workspace_id, resource_type, resource_id, event_filter_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, resource_type, resource_id) DO NOTHING`,
  deleteNotificationSubscription: "DELETE FROM notification_subscriptions WHERE id = ? AND user_id = ?",
  pruneNotificationsExpired: "DELETE FROM notifications WHERE (expires_at IS NOT NULL AND expires_at < ?) OR (archived_at IS NOT NULL AND archived_at < ?)",
  pruneNotificationEvents: "DELETE FROM notification_events WHERE processed_at IS NOT NULL AND processed_at < ?",
  pruneNotificationDeliveries:
    "DELETE FROM notification_deliveries WHERE state IN ('delivered', 'permanently_failed', 'suppressed', 'cancelled') AND COALESCE(delivered_at, last_attempt_at, scheduled_at) < ?",
  insertNotificationDelivery: `INSERT INTO notification_deliveries (id, notification_id, channel, destination_ref, state, idempotency_key, scheduled_at, attempt_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT (idempotency_key) DO NOTHING`,
  completeNotificationDelivery:
    "UPDATE notification_deliveries SET state = 'delivered', delivered_at = ?, last_attempt_at = ?, attempt_count = attempt_count + 1, provider_message_id = ?, lease_expires_at = NULL, last_error_code = NULL, last_error = NULL WHERE id = ?",
  failNotificationDeliveryRetry:
    "UPDATE notification_deliveries SET state = 'retry_wait', scheduled_at = ?, last_attempt_at = ?, attempt_count = attempt_count + 1, lease_expires_at = NULL, last_error_code = ?, last_error = ? WHERE id = ?",
  failNotificationDeliveryPermanent:
    "UPDATE notification_deliveries SET state = 'permanently_failed', last_attempt_at = ?, attempt_count = attempt_count + 1, lease_expires_at = NULL, last_error_code = ?, last_error = ? WHERE id = ?",
  countNotificationDeliveriesByState: "SELECT state, COUNT(*) AS c FROM notification_deliveries GROUP BY state",
  insertNotificationDigestItem:
    "INSERT INTO notification_digest_items (digest_key, notification_id, added_at) VALUES (?, ?, ?) ON CONFLICT (digest_key, notification_id) DO NOTHING",
  listNotificationDigestItems: "SELECT notification_id, added_at FROM notification_digest_items WHERE digest_key = ? ORDER BY added_at ASC",
  deleteNotificationDigestItems: "DELETE FROM notification_digest_items WHERE digest_key = ?",
  countUnprocessedNotificationEvents: "SELECT COUNT(*) AS c, MIN(occurred_at) AS oldest FROM notification_events WHERE processed_at IS NULL AND processing_attempts < 5",
  resetNotificationDelivery:
    "UPDATE notification_deliveries SET state = 'pending', scheduled_at = ?, lease_expires_at = NULL, last_error_code = NULL, last_error = NULL WHERE id = ? AND state IN ('permanently_failed', 'retry_wait')",
  getNotificationEvent: "SELECT * FROM notification_events WHERE id = ?",
  listNotificationChannels: "SELECT * FROM notification_channels WHERE workspace_id = ? ORDER BY created_at ASC",
  listEnabledNotificationChannels: "SELECT * FROM notification_channels WHERE enabled = 1",
  getNotificationChannel: "SELECT * FROM notification_channels WHERE id = ?",
  insertNotificationChannel:
    "INSERT INTO notification_channels (id, workspace_id, name, format, url_enc, events_json, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  deleteNotificationChannel: "DELETE FROM notification_channels WHERE id = ?",
  recordNotificationChannelOk: "UPDATE notification_channels SET last_delivery_at = ?, last_error = NULL WHERE id = ?",
  recordNotificationChannelErr: "UPDATE notification_channels SET last_error = ? WHERE id = ?",
  // ------------------------------------------------------------------
  // source-control: provider configs / installations / repositories /
  // project repository links / webhook deliveries / install-state nonces domain
  // ------------------------------------------------------------------
  // created_at and updated_at are distinct placeholders both bound to createdAt.
  createProviderInstallation: `INSERT INTO provider_installations
     (id, workspace_id, provider, config_id, provider_installation_id, account_id, account_login, account_type, base_url, state, permissions_json, repository_selection, credential_id, webhook_secret_credential_id, created_by, created_at, updated_at, last_sync_at, auto_scan_enabled, pipeline_path, branch_filter, discover_pull_requests, sync_members, avatar_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
  updateProviderInstallation:
    "UPDATE provider_installations SET account_login = ?, account_type = ?, state = ?, permissions_json = ?, repository_selection = ?, avatar_url = ?, updated_at = ? WHERE id = ?",
  setProviderInstallationState: "UPDATE provider_installations SET state = ?, updated_at = ? WHERE id = ?",
  // last_sync_at and updated_at are distinct placeholders both bound to `at`.
  touchProviderInstallationSync: "UPDATE provider_installations SET last_sync_at = ?, updated_at = ? WHERE id = ?",
  setProviderInstallationScan:
    "UPDATE provider_installations SET auto_scan_enabled = ?, pipeline_path = ?, branch_filter = ?, discover_pull_requests = COALESCE(?, discover_pull_requests), sync_members = COALESCE(?, sync_members), updated_at = ? WHERE id = ?",
  touchProviderInstallationScan: "UPDATE provider_installations SET last_scan_at = ?, updated_at = ? WHERE id = ?",
  getProviderInstallation: "SELECT * FROM provider_installations WHERE id = ?",
  findInstallationByProviderInstallationId:
    "SELECT * FROM provider_installations WHERE config_id = ? AND provider_installation_id = ? ORDER BY created_at ASC LIMIT 1",
  findInstallationByRepository:
    "SELECT i.* FROM provider_installations i JOIN provider_repositories r ON r.installation_id = i.id WHERE i.config_id = ? AND r.provider_repository_id = ? ORDER BY i.created_at ASC LIMIT 1",
  listProviderInstallations: "SELECT * FROM provider_installations ORDER BY COALESCE(last_sync_at, 0) ASC LIMIT ?",
  listWorkspaceInstallations: "SELECT * FROM provider_installations WHERE workspace_id = ? ORDER BY created_at ASC",
  // deleteProviderInstallation runs both statements inside the per-store write transaction.
  deleteInstallationRepositories: "DELETE FROM provider_repositories WHERE installation_id = ?",
  deleteProviderInstallation: "DELETE FROM provider_installations WHERE id = ?",
  // COUNT(*) is bigint in PostgreSQL; both stores coerce via num().
  countInstallationRepositories: "SELECT COUNT(*) AS n FROM provider_repositories WHERE installation_id = ?",
  // syncProviderRepositories runs this upsert inside the per-store write transaction; its
  // prune half stays per-store (SQLite loops per-row, PG uses NOT IN (array)).
  upsertProviderRepository: `INSERT INTO provider_repositories
       (id, installation_id, provider_repository_id, owner, name, full_name, clone_url, web_url, default_branch, visibility, archived, metadata_json, last_synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (installation_id, provider_repository_id) DO UPDATE SET
       owner = excluded.owner, name = excluded.name, full_name = excluded.full_name,
       clone_url = excluded.clone_url, web_url = excluded.web_url, default_branch = excluded.default_branch,
       visibility = excluded.visibility, archived = excluded.archived, metadata_json = excluded.metadata_json,
       last_synced_at = excluded.last_synced_at`,
  // listInstallationRepositories stays per-store (dynamic WHERE + LIKE/ILIKE).
  getProviderRepository: "SELECT * FROM provider_repositories WHERE installation_id = ? AND provider_repository_id = ?",
  // created_at and updated_at are distinct placeholders both bound to createdAt.
  createProjectRepositoryLink: `INSERT INTO project_repository_links
       (project_id, workspace_id, installation_id, provider_repository_id, default_branch, pipeline_path, triggers_json, branch, managed, last_scan_sha, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  getProjectRepositoryLink: "SELECT * FROM project_repository_links WHERE project_id = ?",
  findLinkForRepository:
    "SELECT * FROM project_repository_links WHERE installation_id = ? AND provider_repository_id = ? ORDER BY (branch IS NULL) DESC, created_at ASC LIMIT 1",
  // The branch value is bound twice (WHERE and ORDER BY CASE).
  findLinkForRepositoryBranch:
    "SELECT * FROM project_repository_links WHERE installation_id = ? AND provider_repository_id = ? AND (branch = ? OR branch IS NULL) ORDER BY CASE WHEN branch = ? THEN 0 ELSE 1 END LIMIT 1",
  listLinksForInstallation: "SELECT * FROM project_repository_links WHERE installation_id = ? ORDER BY created_at ASC",
  setLinkScanSha: "UPDATE project_repository_links SET last_scan_sha = ? WHERE project_id = ?",
  listWorkspaceRepositoryLinks: "SELECT * FROM project_repository_links WHERE workspace_id = ? ORDER BY created_at ASC",
  setProjectRepositoryLinkTriggers: "UPDATE project_repository_links SET triggers_json = ?, updated_at = ? WHERE project_id = ?",
  deleteProjectRepositoryLink: "DELETE FROM project_repository_links WHERE project_id = ?",
  insertProviderDelivery: `INSERT INTO provider_deliveries
       (id, installation_id, provider, provider_delivery_id, event_type, signature_valid, status, received_at, processed_at, attempt_count, last_error, event_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?)`,
  getProviderDeliveryByProviderId: "SELECT * FROM provider_deliveries WHERE provider = ? AND provider_delivery_id = ?",
  getProviderDelivery: "SELECT * FROM provider_deliveries WHERE id = ?",
  // listWorkspaceDeliveries stays per-store (dynamic WHERE from optional `before`).
  listPendingDeliveries: `SELECT * FROM provider_deliveries
     WHERE (status = 'received' AND received_at < ?) OR (status = 'failed' AND attempt_count < ?)
     ORDER BY received_at ASC LIMIT ?`,
  updateProviderDeliveryStatus: "UPDATE provider_deliveries SET status = ?, processed_at = ?, attempt_count = ?, last_error = ? WHERE id = ?",
  consumeInstallStateNonce: "INSERT INTO install_state_consumed (nonce, expires_at) VALUES (?, ?) ON CONFLICT (nonce) DO NOTHING",
  pruneInstallStateNonces: "DELETE FROM install_state_consumed WHERE expires_at < ?",
  getProviderConfig: "SELECT * FROM source_control_provider_configs WHERE id = ?",
  listProviderConfigs: "SELECT * FROM source_control_provider_configs ORDER BY provider ASC, created_at ASC",
  upsertProviderConfig: `INSERT INTO source_control_provider_configs
       (id, provider, label, enabled, app_id, app_slug, client_id, base_url, secret_credential_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       label = excluded.label, enabled = excluded.enabled, app_id = excluded.app_id, app_slug = excluded.app_slug,
       client_id = excluded.client_id, base_url = excluded.base_url,
       secret_credential_id = excluded.secret_credential_id, updated_at = excluded.updated_at`,
  deleteProviderConfig: "DELETE FROM source_control_provider_configs WHERE id = ?",
  upsertCommit: `INSERT INTO commits
       (provider_repository_id, sha, message, author_name, author_email, authored_at, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider_repository_id, sha) DO UPDATE SET
       message = excluded.message, author_name = excluded.author_name, author_email = excluded.author_email,
       authored_at = excluded.authored_at, fetched_at = excluded.fetched_at`,
  getCommitForRun: `SELECT c.* FROM runs r
     JOIN project_repository_links l ON l.project_id = r.project_id
     JOIN commits c ON c.provider_repository_id = l.provider_repository_id AND c.sha = r.git_sha
     WHERE r.id = ?`,
  // Dedups repo/sha pairs — the same missing commit can be reachable from multiple runs.
  listRunShasMissingCommit: `SELECT DISTINCT l.provider_repository_id AS provider_repository_id, r.git_sha AS sha
     FROM runs r
     JOIN project_repository_links l ON l.project_id = r.project_id
     LEFT JOIN commits c ON c.provider_repository_id = l.provider_repository_id AND c.sha = r.git_sha
     WHERE r.git_sha IS NOT NULL AND c.sha IS NULL
     LIMIT ?`,
} as const;

/** Rewrite `?` placeholders to `$1..$N`, leaving `?` inside single-quoted string literals untouched. */
export function toDollar(sql: string): string {
  let out = "";
  let n = 0;
  let inQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      // '' inside a literal is an escaped quote, not a terminator.
      if (inQuote && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inQuote = !inQuote;
      out += ch;
    } else if (ch === "?" && !inQuote) {
      out += `$${++n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export const PG_SQL: Record<keyof typeof SQL, string> = Object.fromEntries(
  Object.entries(SQL).map(([k, v]) => [k, toDollar(v as string)]),
) as Record<keyof typeof SQL, string>;
