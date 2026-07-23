/**
 * PostgreSQL baseline schema.
 *
 * A *fresh* PostgreSQL database needs only the current shape — it does not replay
 * the 12 SQLite migrations. So this is a single baseline DDL (the store's own
 * migration v1 = "current schema"); `store-postgres` grows its own forward-only
 * migration list from here.
 *
 * Translation notes vs. the SQLite store (`packages/runtime/src/migrations.ts`):
 * - epoch-ms timestamps → `bigint` (avoids 2038; matches the runtime's `num`).
 * - 0/1 flag columns (`archived`, `draining`, `trusted`, `cancel_requested`,
 * `force_password_change`, `revoked`) stay `integer` to keep the row shape
 * identical to the SQLite store so row mappers keep the same semantics.
 * - JSON-array columns (`required_labels`, `labels`, …) stay `text` to match the
 * runtime's `JSON.stringify`/parse contract.
 * - `audit.seq` AUTOINCREMENT → `bigint GENERATED ALWAYS AS IDENTITY` (preserves
 * the monotonic seq cursor used by audit pagination).
 * - Partial and expression indexes (queue index, `lower(email)`, credentials
 * `COALESCE(scope_ref,'')`) port verbatim — PostgreSQL supports them.
 * - Hot-path indexes are included from the start.
 */

/** The current-shape schema, idempotent (`IF NOT EXISTS`). Apply once on open. */
export const PG_BASELINE_DDL = `
  CREATE TABLE IF NOT EXISTS runs (
    id text PRIMARY KEY,
    pipeline text NOT NULL,
    status text NOT NULL,
    started_at bigint NOT NULL,
    finished_at bigint,
    duration_ms bigint,
    exit_code integer,
    git_branch text,
    git_sha text,
    project_id text,
    workspace_id text,
    triggered_by text,
    worker_id text,
    leased_until bigint,
    cancel_requested integer,
    required_labels text,
    required_capabilities text,
    priority integer,
    preferred_labels text,
    sc_provider text,
    sc_config_id text,
    sc_repository_id text,
    sc_event_type text,
    sc_ref text,
    sc_change_number integer,
    sc_delivery_id text,
    sc_status_state text,
    sc_check_run_id text,
    kind text
  );
  -- source context on provider-triggered runs (mirrors SQLite migration v22).
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_provider text;
  -- multiple app configurations: app config that triggered the run (mirrors SQLite v28).
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_config_id text;
  UPDATE runs SET sc_config_id = sc_provider WHERE sc_config_id IS NULL AND sc_provider IS NOT NULL;
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_repository_id text;
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_event_type text;
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_ref text;
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_change_number integer;
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_delivery_id text;
  -- last reported provider status state (mirrors SQLite migration v23).
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_status_state text;
  -- provider check-run id for the Checks API path (mirrors SQLite migration v33).
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS sc_check_run_id text;
  -- run kind: null/"run" = normal, "validation" = dry-run (mirrors SQLite v36).
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS kind text;
  CREATE INDEX IF NOT EXISTS idx_runs_delivery ON runs(sc_delivery_id);
  CREATE INDEX IF NOT EXISTS idx_runs_queued ON runs(started_at) WHERE status = 'queued';
  CREATE INDEX IF NOT EXISTS idx_runs_status_leased ON runs(status, leased_until);
  CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_project_started ON runs(project_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_worker_started ON runs(worker_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_workspace_started ON runs(workspace_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS stages (
    run_id text NOT NULL,
    stage_id text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    duration_ms bigint NOT NULL,
    attempts integer NOT NULL,
    order_index integer NOT NULL,
    started_at bigint,
    finished_at bigint
  );
  CREATE INDEX IF NOT EXISTS idx_stages_run ON stages(run_id);

  CREATE TABLE IF NOT EXISTS projects (
    id text PRIMARY KEY,
    workspace_id text,
    name text NOT NULL,
    repo text NOT NULL,
    branch text,
    file text NOT NULL,
    setup text,
    schedule text,
    archived integer NOT NULL DEFAULT 0,
    created_at bigint NOT NULL,
    required_labels text,
    required_capabilities text,
    priority integer,
    max_concurrency integer,
    preferred_labels text
  );

  CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    name text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    password_hash text,
    force_password_change integer NOT NULL DEFAULT 0,
    role text NOT NULL,
    created_at bigint NOT NULL,
    kind text NOT NULL DEFAULT 'human',
    email text,
    locale text,
    workspace_scope text
  );
  ALTER TABLE users ADD COLUMN IF NOT EXISTS locale text;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS workspace_scope text;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(lower(email)) WHERE email IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_name ON users(lower(name));

  CREATE TABLE IF NOT EXISTS sessions (
    id text PRIMARY KEY,
    user_id text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    created_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    auth_method text NOT NULL DEFAULT 'password',
    authenticated_at bigint NOT NULL DEFAULT 0,
    mfa_verified_at bigint,
    mfa_enrollment_required integer NOT NULL DEFAULT 0,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_method text NOT NULL DEFAULT 'password';
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS authenticated_at bigint NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mfa_verified_at bigint;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mfa_enrollment_required integer NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

  CREATE TABLE IF NOT EXISTS user_mfa_methods (
    id text PRIMARY KEY,
    user_id text NOT NULL,
    kind text NOT NULL,
    state text NOT NULL,
    secret_enc text NOT NULL,
    created_at bigint NOT NULL,
    verified_at bigint,
    pending_expires_at bigint,
    last_used_counter bigint,
    UNIQUE(user_id, kind),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS user_mfa_recovery_codes (
    id text PRIMARY KEY,
    user_id text NOT NULL,
    code_hash text NOT NULL UNIQUE,
    created_at bigint NOT NULL,
    used_at bigint,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_mfa_recovery_user ON user_mfa_recovery_codes(user_id);

  CREATE TABLE IF NOT EXISTS auth_challenges (
    id text PRIMARY KEY,
    user_id text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    kind text NOT NULL,
    created_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    failed_attempts integer NOT NULL DEFAULT 0,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_auth_challenges_user ON auth_challenges(user_id);
  CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires ON auth_challenges(expires_at);

  CREATE TABLE IF NOT EXISTS run_events (
    run_id text NOT NULL,
    sequence bigint NOT NULL,
    type text NOT NULL,
    emitted_at bigint NOT NULL,
    worker_id text,
    payload text NOT NULL,
    PRIMARY KEY (run_id, sequence)
  );

  CREATE TABLE IF NOT EXISTS run_plans (
    run_id text PRIMARY KEY,
    plan text NOT NULL
  );

  CREATE TABLE IF NOT EXISTS credentials (
    id text PRIMARY KEY,
    name text NOT NULL,
    type text NOT NULL,
    scope_kind text NOT NULL,
    scope_ref text,
    provider text NOT NULL DEFAULT 'builtin',
    value_enc text,
    provider_ref text,
    allowed_worker_labels text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    last_rotated_at bigint,
    last_used_at bigint
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_scope_name
    ON credentials(scope_kind, COALESCE(scope_ref, ''), name);

  CREATE TABLE IF NOT EXISTS workers (
    id text PRIMARY KEY,
    host text NOT NULL,
    pid integer NOT NULL,
    concurrency integer NOT NULL,
    labels text NOT NULL,
    version text NOT NULL,
    protocol integer NOT NULL DEFAULT 0,
    started_at bigint NOT NULL,
    last_seen bigint NOT NULL,
    active integer NOT NULL DEFAULT 0,
    draining integer NOT NULL DEFAULT 0,
    capabilities text,
    identity text,
    trusted integer NOT NULL DEFAULT 0,
    trusted_labels text,
    proxy_mode text,
    proxy_revision bigint
  );
  ALTER TABLE workers ADD COLUMN IF NOT EXISTS proxy_mode text;
  ALTER TABLE workers ADD COLUMN IF NOT EXISTS proxy_revision bigint;

  CREATE TABLE IF NOT EXISTS worker_identities (
    name text PRIMARY KEY,
    token_hash text NOT NULL UNIQUE,
    trusted_labels text NOT NULL DEFAULT '[]',
    revoked integer NOT NULL DEFAULT 0,
    created_at bigint NOT NULL,
    last_seen_at bigint
  );

  CREATE TABLE IF NOT EXISTS audit (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at bigint NOT NULL,
    actor text NOT NULL,
    action text NOT NULL,
    target text NOT NULL,
    workspace_id text,
    details text
  );
  CREATE INDEX IF NOT EXISTS idx_audit_target ON audit(target, seq DESC);
  ALTER TABLE audit ADD COLUMN IF NOT EXISTS workspace_id text;
  CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit(workspace_id, seq DESC);

  -- immutable per-project config revision history (mirrors SQLite migration v37).
  CREATE TABLE IF NOT EXISTS project_config_versions (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project_id text NOT NULL,
    workspace_id text,
    at bigint NOT NULL,
    actor text NOT NULL,
    config text NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pcv_project ON project_config_versions(project_id, seq DESC);

  CREATE TABLE IF NOT EXISTS meta (
    key text PRIMARY KEY,
    value text NOT NULL
  );

  CREATE TABLE IF NOT EXISTS artifacts (
    run_id text NOT NULL,
    stage_id text NOT NULL,
    name text NOT NULL,
    size_bytes bigint NOT NULL,
    sha256 text NOT NULL,
    created_at bigint NOT NULL,
    PRIMARY KEY (run_id, name)
  );
  CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id);

  -- workspaces. The columns above are for fresh DBs; these ALTERs
  -- add them to a database created before  (schema v1 → v2). Both idempotent.
  ALTER TABLE projects ADD COLUMN IF NOT EXISTS workspace_id text;
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS workspace_id text;

  CREATE TABLE IF NOT EXISTS workspaces (
    id text PRIMARY KEY,
    slug text NOT NULL UNIQUE,
    name text NOT NULL,
    created_at bigint NOT NULL,
    archived integer NOT NULL DEFAULT 0,
    max_concurrency integer,
    retention_days integer,
    allowed_labels text,
    artifact_quota_bytes bigint
  );
  ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS max_concurrency integer;
  ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS retention_days integer;
  ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS allowed_labels text;
  ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS artifact_quota_bytes bigint;
  CREATE TABLE IF NOT EXISTS workspace_members (
    workspace_id text NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL,
    created_at bigint NOT NULL,
    managed integer NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, user_id)
  );
  -- org-member sync ownership marker (mirrors SQLite v35): removed on org-leave, manual grants untouched.
  ALTER TABLE workspace_members ADD COLUMN IF NOT EXISTS managed integer NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id);
  CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id);
  CREATE INDEX IF NOT EXISTS idx_runs_workspace_started ON runs(workspace_id, started_at DESC);

  -- project slugs + per-project run numbers (mirrors SQLite migration v44). Slug
  -- backfill (unique-per-workspace) runs in ensureSchemaVersion; here just the shape.
  ALTER TABLE projects ADD COLUMN IF NOT EXISTS slug text;
  ALTER TABLE projects ADD COLUMN IF NOT EXISTS run_counter integer NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN IF NOT EXISTS run_number integer;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_workspace_slug ON projects(workspace_id, slug);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_project_number ON runs(project_id, run_number) WHERE run_number IS NOT NULL;

  -- Default workspace + backfill (non-disruptive; matches the SQLite migration v13).
  INSERT INTO workspaces (id, slug, name, created_at, archived) VALUES ('ws-default','default','Default',0,0) ON CONFLICT (slug) DO NOTHING;
  UPDATE projects SET workspace_id = 'ws-default' WHERE workspace_id IS NULL;
  UPDATE runs SET workspace_id = 'ws-default' WHERE workspace_id IS NULL AND project_id IS NOT NULL;
  INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    SELECT 'ws-default', id,
      CASE role WHEN 'admin' THEN 'workspace_admin' WHEN 'member' THEN 'workspace_member' ELSE 'workspace_viewer' END,
      created_at
    FROM users
    WHERE id NOT IN (SELECT user_id FROM workspace_members WHERE workspace_id = 'ws-default');

  -- source-control provider integration (mirrors SQLite migration v21).
  CREATE TABLE IF NOT EXISTS provider_installations (
    id text PRIMARY KEY,
    workspace_id text NOT NULL,
    provider text NOT NULL,
    provider_installation_id text NOT NULL,
    config_id text,
    account_id text NOT NULL,
    account_login text NOT NULL,
    account_type text NOT NULL,
    base_url text,
    state text NOT NULL,
    permissions_json text NOT NULL,
    repository_selection text NOT NULL,
    credential_id text,
    webhook_secret_credential_id text,
    created_by text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    last_sync_at bigint,
    auto_scan_enabled integer NOT NULL DEFAULT 0,
    pipeline_path text,
    branch_filter text,
    last_scan_at bigint,
    avatar_url text
  );
  -- auto-onboarding columns on existing installs.
  ALTER TABLE provider_installations ADD COLUMN IF NOT EXISTS auto_scan_enabled integer NOT NULL DEFAULT 0;
  ALTER TABLE provider_installations ADD COLUMN IF NOT EXISTS pipeline_path text;
  ALTER TABLE provider_installations ADD COLUMN IF NOT EXISTS branch_filter text;
  ALTER TABLE provider_installations ADD COLUMN IF NOT EXISTS last_scan_at bigint;
  -- per-PR discovery + member-sync toggles (mirrors SQLite v35), both off by default.
  ALTER TABLE provider_installations ADD COLUMN IF NOT EXISTS discover_pull_requests integer NOT NULL DEFAULT 0;
  ALTER TABLE provider_installations ADD COLUMN IF NOT EXISTS sync_members integer NOT NULL DEFAULT 0;
  -- account/namespace avatar URL (mirrors SQLite v48), nullable.
  ALTER TABLE provider_installations ADD COLUMN IF NOT EXISTS avatar_url text;
  -- multiple app configurations: app config attribution (mirrors SQLite v28). Identity index
  -- keys on config_id so two apps can see the same account without collision.
  ALTER TABLE provider_installations ADD COLUMN IF NOT EXISTS config_id text;
  UPDATE provider_installations SET config_id = provider WHERE config_id IS NULL;
  CREATE INDEX IF NOT EXISTS idx_provider_installations_workspace ON provider_installations(workspace_id, created_at ASC);
  DROP INDEX IF EXISTS idx_provider_installations_identity;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_installations_identity ON provider_installations(COALESCE(config_id, provider), COALESCE(base_url, ''), provider_installation_id);

  CREATE TABLE IF NOT EXISTS provider_repositories (
    id text PRIMARY KEY,
    installation_id text NOT NULL,
    provider_repository_id text NOT NULL,
    owner text NOT NULL,
    name text NOT NULL,
    full_name text NOT NULL,
    clone_url text NOT NULL,
    web_url text NOT NULL,
    default_branch text,
    visibility text,
    archived integer NOT NULL DEFAULT 0,
    metadata_json text NOT NULL,
    last_synced_at bigint NOT NULL,
    UNIQUE(installation_id, provider_repository_id)
  );
  CREATE INDEX IF NOT EXISTS idx_provider_repositories_installation ON provider_repositories(installation_id, full_name ASC);

  CREATE TABLE IF NOT EXISTS project_repository_links (
    project_id text PRIMARY KEY,
    workspace_id text NOT NULL,
    installation_id text NOT NULL,
    provider_repository_id text NOT NULL,
    default_branch text,
    pipeline_path text NOT NULL,
    triggers_json text,
    branch text,
    managed integer NOT NULL DEFAULT 0,
    last_scan_sha text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL
  );
  -- multibranch columns on existing links.
  ALTER TABLE project_repository_links ADD COLUMN IF NOT EXISTS branch text;
  ALTER TABLE project_repository_links ADD COLUMN IF NOT EXISTS managed integer NOT NULL DEFAULT 0;
  ALTER TABLE project_repository_links ADD COLUMN IF NOT EXISTS last_scan_sha text;
  -- The unique index on project_repository_links is owned by ensureSchemaVersion (pg-store):
  -- one managed link per repo, created only after the one-project-per-repo merge dedups rows.
  CREATE INDEX IF NOT EXISTS idx_repository_links_lookup ON project_repository_links(installation_id, provider_repository_id);

  CREATE TABLE IF NOT EXISTS provider_deliveries (
    id text PRIMARY KEY,
    installation_id text,
    provider text NOT NULL,
    provider_delivery_id text NOT NULL,
    event_type text NOT NULL,
    signature_valid integer NOT NULL,
    status text NOT NULL,
    received_at bigint NOT NULL,
    processed_at bigint,
    attempt_count integer NOT NULL DEFAULT 0,
    last_error text,
    event_json text,
    UNIQUE(provider, provider_delivery_id)
  );
  ALTER TABLE provider_deliveries ADD COLUMN IF NOT EXISTS event_json text;
  CREATE INDEX IF NOT EXISTS idx_provider_deliveries_installation ON provider_deliveries(installation_id, received_at DESC);

  -- single-use install-state nonces (mirrors SQLite migration v24).
  CREATE TABLE IF NOT EXISTS install_state_consumed (
    nonce text PRIMARY KEY,
    expires_at bigint NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_install_state_expires ON install_state_consumed(expires_at);

  -- admin-managed source-control provider *app* configs (mirrors SQLite
  -- migration v25). Secrets never stored here — only secret_credential_id.
  CREATE TABLE IF NOT EXISTS source_control_provider_configs (
    id text PRIMARY KEY,
    provider text NOT NULL,
    label text,
    enabled integer NOT NULL DEFAULT 1,
    app_id text,
    app_slug text,
    client_id text,
    base_url text,
    secret_credential_id text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL
  );
  -- multiple app configurations: promote provider→id PK so many apps per provider coexist
  -- (mirrors SQLite v28). Idempotent: backfill id=provider, then swap the PK.
  ALTER TABLE source_control_provider_configs ADD COLUMN IF NOT EXISTS id text;
  ALTER TABLE source_control_provider_configs ADD COLUMN IF NOT EXISTS label text;
  UPDATE source_control_provider_configs SET id = provider WHERE id IS NULL;
  ALTER TABLE source_control_provider_configs ALTER COLUMN id SET NOT NULL;
  ALTER TABLE source_control_provider_configs DROP CONSTRAINT IF EXISTS source_control_provider_configs_pkey;
  ALTER TABLE source_control_provider_configs ADD PRIMARY KEY (id);
  CREATE INDEX IF NOT EXISTS idx_scpc_provider ON source_control_provider_configs(provider);

  -- Single-row fleet-default outbound proxy (mirrors SQLite v30).
  -- Default-off; absence or enabled=0 means direct connections.
  CREATE TABLE IF NOT EXISTS outbound_proxy (
    id text PRIMARY KEY,
    enabled integer NOT NULL DEFAULT 0,
    url text,
    username text,
    password_enc text,
    no_proxy text NOT NULL DEFAULT '[]',
    source text NOT NULL DEFAULT 'ui',
    revision bigint NOT NULL DEFAULT 0,
    updated_at bigint NOT NULL DEFAULT 0,
    updated_by text NOT NULL DEFAULT ''
  );

  -- Proven provider user identities for org-member→workspace-member mapping (mirrors SQLite v35).
  CREATE TABLE IF NOT EXISTS user_external_identities (
    config_id text NOT NULL,
    provider text NOT NULL,
    provider_user_id text NOT NULL,
    user_id text NOT NULL,
    login text NOT NULL,
    verified_at bigint NOT NULL,
    PRIMARY KEY (config_id, provider_user_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_user_external_identities_user ON user_external_identities(config_id, user_id);

  -- user notifications: outbox events, inbox rows, preferences, subscriptions (mirrors SQLite v38).
  CREATE TABLE IF NOT EXISTS notification_events (
    id text PRIMARY KEY,
    workspace_id text,
    project_id text,
    event_type text NOT NULL,
    category text NOT NULL,
    severity text NOT NULL,
    kind text NOT NULL,
    source_type text NOT NULL,
    source_id text NOT NULL,
    actor_id text,
    occurred_at bigint NOT NULL,
    dedupe_key text NOT NULL UNIQUE,
    payload_json text NOT NULL,
    processed_at bigint,
    processing_attempts integer NOT NULL DEFAULT 0,
    last_error text
  );
  CREATE INDEX IF NOT EXISTS idx_nevents_unprocessed ON notification_events(processed_at, occurred_at);

  CREATE TABLE IF NOT EXISTS notifications (
    id text PRIMARY KEY,
    event_id text NOT NULL,
    user_id text NOT NULL,
    workspace_id text,
    project_id text,
    title_key text NOT NULL,
    body_key text NOT NULL,
    render_data_json text NOT NULL,
    severity text NOT NULL,
    kind text NOT NULL,
    action_type text,
    action_target text,
    created_at bigint NOT NULL,
    read_at bigint,
    resolved_at bigint,
    archived_at bigint,
    expires_at bigint,
    UNIQUE(event_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS notification_preferences (
    user_id text NOT NULL,
    workspace_id text NOT NULL DEFAULT '',
    category text NOT NULL,
    event_type text NOT NULL DEFAULT '',
    in_app_mode text NOT NULL,
    email_mode text NOT NULL,
    updated_at bigint NOT NULL,
    PRIMARY KEY(user_id, workspace_id, category, event_type)
  );

  CREATE TABLE IF NOT EXISTS notification_subscriptions (
    id text PRIMARY KEY,
    user_id text NOT NULL,
    workspace_id text NOT NULL,
    resource_type text NOT NULL,
    resource_id text NOT NULL,
    event_filter_json text NOT NULL,
    created_at bigint NOT NULL,
    UNIQUE(user_id, resource_type, resource_id)
  );
  CREATE INDEX IF NOT EXISTS idx_nsubs_resource ON notification_subscriptions(resource_type, resource_id);

  -- email delivery (mirrors SQLite v39): verified addresses + durable delivery queue.
  ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at bigint;
  CREATE TABLE IF NOT EXISTS notification_deliveries (
    id text PRIMARY KEY,
    notification_id text NOT NULL,
    channel text NOT NULL,
    destination_ref text,
    state text NOT NULL,
    idempotency_key text NOT NULL UNIQUE,
    scheduled_at bigint NOT NULL,
    claimed_at bigint,
    claimed_by text,
    lease_expires_at bigint,
    attempt_count integer NOT NULL DEFAULT 0,
    last_attempt_at bigint,
    delivered_at bigint,
    provider_message_id text,
    last_error_code text,
    last_error text
  );
  CREATE INDEX IF NOT EXISTS idx_ndeliv_due ON notification_deliveries(state, scheduled_at);
  CREATE INDEX IF NOT EXISTS idx_ndeliv_notification ON notification_deliveries(notification_id);

  -- digest scheduling (mirrors SQLite v40).
  ALTER TABLE users ADD COLUMN IF NOT EXISTS timezone text;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS digest_hour integer;
  CREATE TABLE IF NOT EXISTS notification_digest_items (
    digest_key text NOT NULL,
    notification_id text NOT NULL,
    added_at bigint NOT NULL,
    PRIMARY KEY (digest_key, notification_id)
  );

  -- workspace notification channels (mirrors SQLite v41).
  CREATE TABLE IF NOT EXISTS notification_channels (
    id text PRIMARY KEY,
    workspace_id text NOT NULL,
    name text NOT NULL,
    format text NOT NULL,
    url_enc text NOT NULL,
    events_json text NOT NULL DEFAULT '[]',
    enabled integer NOT NULL DEFAULT 1,
    created_at bigint NOT NULL,
    last_delivery_at bigint,
    last_error text
  );
  CREATE INDEX IF NOT EXISTS idx_nchan_workspace ON notification_channels(workspace_id);

  -- Single-row fleet-default SMTP config (mirrors SQLite v42).
  -- Default-off; the password is stored only as an encrypted blob.
  CREATE TABLE IF NOT EXISTS smtp_config (
    id text PRIMARY KEY,
    enabled integer NOT NULL DEFAULT 0,
    host text,
    port integer NOT NULL DEFAULT 587,
    tls text NOT NULL DEFAULT 'starttls',
    username text,
    password_enc text,
    from_address text,
    reply_to text,
    external_base_url text,
    timeout_ms integer NOT NULL DEFAULT 15000,
    max_attempts integer NOT NULL DEFAULT 8,
    rate_limits_json text,
    source text NOT NULL DEFAULT 'ui',
    revision bigint NOT NULL DEFAULT 0,
    updated_at bigint NOT NULL DEFAULT 0,
    updated_by text NOT NULL DEFAULT ''
  );

  -- Admin-authored, instance-wide announcement banners (mirrors SQLite v46/v47).
  CREATE TABLE IF NOT EXISTS announcements (
    id text PRIMARY KEY,
    title text,
    body text NOT NULL,
    level text NOT NULL DEFAULT 'info',
    enabled integer NOT NULL DEFAULT 1,
    dismissible integer NOT NULL DEFAULT 1,
    priority integer NOT NULL DEFAULT 0,
    target_roles text NOT NULL DEFAULT '[]',
    starts_at bigint,
    ends_at bigint,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    created_by text NOT NULL DEFAULT '',
    updated_by text NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_announcements_enabled ON announcements(enabled);
  -- v24 (title/priority/role targeting): add columns to DBs already at v23.
  ALTER TABLE announcements ADD COLUMN IF NOT EXISTS title text;
  ALTER TABLE announcements ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 0;
  ALTER TABLE announcements ADD COLUMN IF NOT EXISTS target_roles text NOT NULL DEFAULT '[]';

  CREATE TABLE IF NOT EXISTS commits (
    provider_repository_id text NOT NULL,
    sha text NOT NULL,
    message text NOT NULL,
    author_name text,
    author_email text,
    authored_at bigint,
    fetched_at bigint NOT NULL,
    PRIMARY KEY (provider_repository_id, sha)
  );
`;

/** Every table the baseline creates (for verification / introspection). */
export const PG_TABLES = [
  "runs",
  "stages",
  "projects",
  "workspaces",
  "workspace_members",
  "users",
  "sessions",
  "run_events",
  "run_plans",
  "credentials",
  "workers",
  "worker_identities",
  "audit",
  "project_config_versions",
  "meta",
  "artifacts",
  "provider_installations",
  "provider_repositories",
  "project_repository_links",
  "provider_deliveries",
  "install_state_consumed",
  "source_control_provider_configs",
  "user_mfa_methods",
  "user_mfa_recovery_codes",
  "auth_challenges",
  "outbound_proxy",
  "user_external_identities",
  "notification_events",
  "notifications",
  "notification_preferences",
  "notification_subscriptions",
  "notification_deliveries",
  "notification_digest_items",
  "notification_channels",
  "smtp_config",
  "announcements",
  "commits",
] as const;

/** The minimal surface this package needs from a `pg` client/pool. */
export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
}

/** Apply the baseline schema. Idempotent — safe to call on every open. */
export async function applyBaselineSchema(db: PgQueryable): Promise<void> {
  await db.query(PG_BASELINE_DDL);
}
