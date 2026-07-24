/**
 * Explicit, versioned schema migrations (CP-0006).
 *
 * The store used to `CREATE TABLE IF NOT EXISTS` plus an unconditional loop of
 * `ALTER TABLE … ADD COLUMN` wrapped in try/catch on *every* startup — schema
 * changes were opportunistic and swallowed errors. Instead, migrations are now
 * an ordered list applied once each, gated by SQLite's `PRAGMA user_version`:
 * on open we apply only those with a version above the database's current one,
 * each in its own transaction, then stamp the new version. After the latest
 * migration is stamped the whole block is skipped — startup no longer mutates
 * the schema on a database that is already current.
 *
 * Adding a column or table later means appending a migration with plain SQL —
 * never editing an applied one, and never a try/catch around DDL.
 */

/** The minimal surface a migration needs from a node:sqlite `DatabaseSync`. */
export interface MigratableDb {
  exec(sql: string): void;
  prepare(sql: string): { get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown };
}

export interface Migration {
  version: number;
  name: string;
  up(db: MigratableDb): void;
}

export interface MigrationReport {
  /** Schema version the database was at before this run. */
  from: number;
  /** Schema version after applying pending migrations. */
  to: number;
  /** `"<version>:<name>"` for each migration applied, in order. */
  applied: string[];
}

// Full current shape. A fresh database gets everything from these CREATEs; an
// older one (created by the pre-migration code, still at user_version 0) keeps
// its tables and is topped up by ensureColumns below.
const BASELINE_DDL = `
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    pipeline TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    duration_ms INTEGER,
    exit_code INTEGER,
    git_branch TEXT,
    git_sha TEXT,
    project_id TEXT,
    triggered_by TEXT,
    worker_id TEXT,
    leased_until INTEGER,
    cancel_requested INTEGER,
    required_labels TEXT,
    required_capabilities TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runs_queued ON runs(started_at) WHERE status = 'queued';
  CREATE TABLE IF NOT EXISTS stages (
    run_id TEXT NOT NULL,
    stage_id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    attempts INTEGER NOT NULL,
    order_index INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_stages_run ON stages(run_id);
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    repo TEXT NOT NULL,
    branch TEXT,
    file TEXT NOT NULL,
    setup TEXT,
    schedule TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    required_labels TEXT,
    required_capabilities TEXT
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    force_password_change INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'human',
    email TEXT,
    locale TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(lower(email)) WHERE email IS NOT NULL;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    auth_method TEXT NOT NULL DEFAULT 'password',
    authenticated_at INTEGER NOT NULL DEFAULT 0,
    mfa_verified_at INTEGER,
    mfa_enrollment_required INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS user_mfa_methods (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    verified_at INTEGER,
    pending_expires_at INTEGER,
    last_used_counter INTEGER,
    UNIQUE(user_id, kind),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS user_mfa_recovery_codes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    code_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_mfa_recovery_user ON user_mfa_recovery_codes(user_id);
  CREATE TABLE IF NOT EXISTS auth_challenges (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_auth_challenges_user ON auth_challenges(user_id);
  CREATE INDEX IF NOT EXISTS idx_auth_challenges_expiry ON auth_challenges(expires_at);
  CREATE TABLE IF NOT EXISTS run_events (
    run_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    type TEXT NOT NULL,
    emitted_at INTEGER NOT NULL,
    worker_id TEXT,
    payload TEXT NOT NULL,
    PRIMARY KEY (run_id, sequence)
  );
  CREATE TABLE IF NOT EXISTS run_plans (
    run_id TEXT PRIMARY KEY,
    plan TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS credentials (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_ref TEXT,
    provider TEXT NOT NULL DEFAULT 'builtin',
    value_enc TEXT,
    provider_ref TEXT,
    allowed_worker_labels TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_rotated_at INTEGER,
    last_used_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_scope_name
    ON credentials(scope_kind, COALESCE(scope_ref, ''), name);
  CREATE TABLE IF NOT EXISTS workers (
    id TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    pid INTEGER NOT NULL,
    concurrency INTEGER NOT NULL,
    labels TEXT NOT NULL,
    version TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 0,
    draining INTEGER NOT NULL DEFAULT 0,
    capabilities TEXT
  );
  CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    workspace_id TEXT,
    details TEXT
  );
`;

// Columns added across earlier versions. On a database that predates them the
// CREATE above is a no-op (the table already exists), so add anything missing.
// Checked against the live table, not guessed at via swallowed ALTER errors.
const BASELINE_COLUMNS: ReadonlyArray<readonly [table: string, column: string, type: string]> = [
  ["stages", "started_at", "INTEGER"],
  ["stages", "finished_at", "INTEGER"],
  ["runs", "project_id", "TEXT"],
  ["runs", "triggered_by", "TEXT"],
  ["runs", "worker_id", "TEXT"],
  ["runs", "leased_until", "INTEGER"],
  ["runs", "cancel_requested", "INTEGER"],
  ["projects", "schedule", "TEXT"],
  ["projects", "archived", "INTEGER"],
  ["users", "password_hash", "TEXT"],
  ["users", "force_password_change", "INTEGER"],
  ["runs", "required_labels", "TEXT"],
  ["projects", "required_labels", "TEXT"],
  ["runs", "required_capabilities", "TEXT"],
  ["projects", "required_capabilities", "TEXT"],
  ["workers", "capabilities", "TEXT"],
  ["workers", "identity", "TEXT"],
  ["workers", "trusted", "INTEGER"],
  ["workers", "trusted_labels", "TEXT"],
];

function hasColumn(db: MigratableDb, table: string, column: string): boolean {
  const rows = db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>;
  return rows.some((r) => r.name === column);
}

function hasTable(db: MigratableDb, table: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined;
}

/** Turn a project name into a URL slug: lowercase, non-alnum → `-`, collapsed,
 * trimmed, guaranteed leading alnum. Same shape as `slugifyWorkspace`. */
export function slugifyName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  const s = base === "" ? "project" : base;
  return /^[a-z0-9]/.test(s) ? s : `p-${s}`;
}

/** First of `slug`, `slug-2`, `slug-3`… not already in `taken`. */
export function uniqueSlug(slug: string, taken: Set<string>): string {
  if (!taken.has(slug)) return slug;
  for (let i = 2; ; i++) {
    const candidate = `${slug}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function ensureColumns(db: MigratableDb): void {
  for (const [table, column, type] of BASELINE_COLUMNS) {
    if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

/** The ordered migration list. Append only; never edit an applied entry. */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "baseline",
    up(db) {
      db.exec(BASELINE_DDL);
      ensureColumns(db);
    },
  },
  {
    // workers advertise a protocol version; the server stamps the version it
    // speaks into `meta` so a worker can refuse an incompatible peer.
    version: 2,
    name: "worker-protocol-and-meta",
    up(db) {
      if (!hasColumn(db, "workers", "protocol")) db.exec("ALTER TABLE workers ADD COLUMN protocol INTEGER");
      db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    },
  },
  {
    // collected run outputs, stored in the shared per-run artifacts dir with
    // integrity metadata so any process can list/retrieve them without touching a
    // worker's filesystem.
    version: 3,
    name: "artifacts",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS artifacts (
        run_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, name)
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id)");
    },
  },
  {
    version: 4,
    name: "password-auth-sessions",
    up(db) {
      if (!hasColumn(db, "users", "password_hash")) db.exec("ALTER TABLE users ADD COLUMN password_hash TEXT");
      if (!hasColumn(db, "users", "force_password_change")) db.exec("ALTER TABLE users ADD COLUMN force_password_change INTEGER NOT NULL DEFAULT 0");
      db.exec(`CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)");
    },
  },
  {
    // Service accounts: a password-less, token-only identity for automation.
    // Existing users default to `human`.
    version: 5,
    name: "user-kind-service-accounts",
    up(db) {
      if (!hasColumn(db, "users", "kind")) db.exec("ALTER TABLE users ADD COLUMN kind TEXT NOT NULL DEFAULT 'human'");
    },
  },
  {
    // Login email: an optional, unique (case-insensitive) sign-in identifier in
    // addition to the username. Existing users have no email until they set one.
    version: 6,
    name: "user-login-email",
    up(db) {
      if (!hasColumn(db, "users", "email")) db.exec("ALTER TABLE users ADD COLUMN email TEXT");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(lower(email)) WHERE email IS NOT NULL");
    },
  },
  {
    // first-class typed, scoped credentials. References live in the IR;
    // values stay encrypted at rest here and are resolved just-in-time per stage.
    version: 7,
    name: "credentials",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS credentials (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT NOT NULL,
          scope_kind TEXT NOT NULL,
          scope_ref TEXT,
          provider TEXT NOT NULL DEFAULT 'builtin',
          value_enc TEXT,
          provider_ref TEXT,
          allowed_worker_labels TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_rotated_at INTEGER,
          last_used_at INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_scope_name
          ON credentials(scope_kind, COALESCE(scope_ref, ''), name);
      `);
    },
  },
  {
    // run routing. A queued run carries a snapshot of its project's required
    // worker labels; the claim picks the oldest compatible run. Existing rows get
    // NULL → no requirements → claimable by any worker.
    version: 8,
    name: "run-and-project-routing",
    up(db) {
      if (hasTable(db, "runs") && !hasColumn(db, "runs", "required_labels")) db.exec("ALTER TABLE runs ADD COLUMN required_labels TEXT");
      if (hasTable(db, "projects") && !hasColumn(db, "projects", "required_labels")) db.exec("ALTER TABLE projects ADD COLUMN required_labels TEXT");
    },
  },
  {
    // worker capabilities + per-run required capabilities (parallel to
    // labels), plus a partial index over queued runs for the claim/read-model
    // scans. Existing rows get NULL → no requirements / detected-only capabilities.
    version: 9,
    name: "worker-capabilities",
    up(db) {
      if (hasTable(db, "workers") && !hasColumn(db, "workers", "capabilities")) db.exec("ALTER TABLE workers ADD COLUMN capabilities TEXT");
      if (hasTable(db, "runs") && !hasColumn(db, "runs", "required_capabilities")) db.exec("ALTER TABLE runs ADD COLUMN required_capabilities TEXT");
      if (hasTable(db, "projects") && !hasColumn(db, "projects", "required_capabilities")) db.exec("ALTER TABLE projects ADD COLUMN required_capabilities TEXT");
      if (hasTable(db, "runs")) db.exec("CREATE INDEX IF NOT EXISTS idx_runs_queued ON runs(started_at) WHERE status = 'queued'");
    },
  },
  {
    // worker trust. Durable, server-owned worker identities carry an
    // enrollment token (sha256 hash at rest) and a set of *trusted* labels that
    // only the server assigns. A worker authenticates by presenting its name +
    // token at registration; on success the `workers` row is stamped `trusted=1`
    // with the identity's server-assigned labels. Self-asserted `labels` remain
    // untrusted hints — privileged gates (production routing, credential access)
    // match only `trusted_labels`, so a worker can't self-grant a privileged label.
    version: 10,
    name: "worker-trust-identities",
    up(db) {
      if (hasTable(db, "workers")) {
        if (!hasColumn(db, "workers", "identity")) db.exec("ALTER TABLE workers ADD COLUMN identity TEXT");
        if (!hasColumn(db, "workers", "trusted")) db.exec("ALTER TABLE workers ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0");
        if (!hasColumn(db, "workers", "trusted_labels")) db.exec("ALTER TABLE workers ADD COLUMN trusted_labels TEXT");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS worker_identities (
        name TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        trusted_labels TEXT NOT NULL DEFAULT '[]',
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER
      )`);
    },
  },
  {
    // advanced scheduling — per-run `priority` (higher claims first; runs
    // inherit the project default at enqueue, overridable per trigger) and
    // `preferred_labels` (soft affinity); per-project `priority` default and
    // `max_concurrency` (cap on simultaneous running runs; NULL = unlimited).
    // Existing rows → NULL → priority 0 / no preferred labels / unlimited.
    version: 11,
    name: "scheduling-priority-concurrency",
    up(db) {
      if (hasTable(db, "runs")) {
        if (!hasColumn(db, "runs", "priority")) db.exec("ALTER TABLE runs ADD COLUMN priority INTEGER");
        if (!hasColumn(db, "runs", "preferred_labels")) db.exec("ALTER TABLE runs ADD COLUMN preferred_labels TEXT");
      }
      if (hasTable(db, "projects")) {
        if (!hasColumn(db, "projects", "priority")) db.exec("ALTER TABLE projects ADD COLUMN priority INTEGER");
        if (!hasColumn(db, "projects", "max_concurrency")) db.exec("ALTER TABLE projects ADD COLUMN max_concurrency INTEGER");
        if (!hasColumn(db, "projects", "preferred_labels")) db.exec("ALTER TABLE projects ADD COLUMN preferred_labels TEXT");
      }
    },
  },
  {
    // hot-path indexes for the run/queue/audit queries that
    // currently full-scan as history grows. The pre-existing partial
    // `idx_runs_queued(started_at) WHERE status='queued'` stays — it serves the
    // queue claim scan; these cover the paths it doesn't:
    // - reapExpiredRuns: WHERE status='running' AND leased_until < ?
    // - global / project / worker run lists: ORDER BY started_at DESC
    // - per-target audit trails: WHERE target = ? ORDER BY seq DESC
    // run_events(run_id, sequence) (PK) and idx_artifacts_run already cover their
    // hot paths and are left untouched.
    version: 12,
    name: "scale0-hot-path-indexes",
    up(db) {
      if (hasTable(db, "runs")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_runs_status_leased ON runs(status, leased_until)");
        db.exec("CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC)");
        db.exec("CREATE INDEX IF NOT EXISTS idx_runs_project_started ON runs(project_id, started_at DESC)");
        db.exec("CREATE INDEX IF NOT EXISTS idx_runs_worker_started ON runs(worker_id, started_at DESC)");
      }
      if (hasTable(db, "audit")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_audit_target ON audit(target, seq DESC)");
      }
    },
  },
  {
    // first-class workspaces — the owner/grouping entity above
    // projects. Adds `workspaces` + `workspace_members`, a `workspace_id` on
    // projects and (project) runs, and a non-disruptive backfill: a `Default`
    // workspace gets every existing project + project run, and every existing
    // user becomes a member with the workspace-role matching their server role.
    version: 13,
    name: "workspaces",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS workspace_members (
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
      )`);
      if (hasTable(db, "projects") && !hasColumn(db, "projects", "workspace_id")) db.exec("ALTER TABLE projects ADD COLUMN workspace_id TEXT");
      if (hasTable(db, "runs") && !hasColumn(db, "runs", "workspace_id")) db.exec("ALTER TABLE runs ADD COLUMN workspace_id TEXT");

      // Backfill: a single Default workspace owns everything that exists today.
      // Values are controlled constants, so an inlined `exec` is safe here. Each
      // step is guarded so a partial schema (e.g. a focused migration test) is fine.
      const now = Date.now();
      db.exec(`INSERT INTO workspaces (id, slug, name, created_at, archived) VALUES ('${DEFAULT_WORKSPACE_ID}', 'default', 'Default', ${now}, 0) ON CONFLICT(slug) DO NOTHING`);
      if (hasTable(db, "projects")) {
        db.exec(`UPDATE projects SET workspace_id = '${DEFAULT_WORKSPACE_ID}' WHERE workspace_id IS NULL`);
        db.exec("CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id)");
      }
      if (hasTable(db, "runs")) {
        db.exec(`UPDATE runs SET workspace_id = '${DEFAULT_WORKSPACE_ID}' WHERE workspace_id IS NULL AND project_id IS NOT NULL`);
        db.exec("CREATE INDEX IF NOT EXISTS idx_runs_workspace_started ON runs(workspace_id, started_at DESC)");
      }
      if (hasTable(db, "users")) {
        // Map the coarse server role to a workspace role for each existing user.
        db.exec(
          `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
           SELECT '${DEFAULT_WORKSPACE_ID}', id,
             CASE role WHEN 'admin' THEN 'workspace_admin' WHEN 'member' THEN 'workspace_member' ELSE 'workspace_viewer' END,
             created_at
           FROM users
           WHERE id NOT IN (SELECT user_id FROM workspace_members WHERE workspace_id = '${DEFAULT_WORKSPACE_ID}')`,
        );
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id)");
    },
  },
  {
    // a workspace can cap its concurrently-running runs — an
    // operational limit on the workspace's share of the fleet, enforced in the
    // claim loop alongside the per-project cap.
    version: 14,
    name: "workspace-concurrency",
    up(db) {
      if (hasTable(db, "workspaces") && !hasColumn(db, "workspaces", "max_concurrency")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN max_concurrency INTEGER");
      }
    },
  },
  {
    // a workspace can set a retention window (in days). The GC
    // prunes a run after its workspace's retention, overriding the instance
    // default — `instance < workspace` precedence. Null = inherit the instance.
    version: 15,
    name: "workspace-retention",
    up(db) {
      if (hasTable(db, "workspaces") && !hasColumn(db, "workspaces", "retention_days")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN retention_days INTEGER");
      }
    },
  },
  {
    // a workspace can restrict its projects to an allowed set of
    // worker labels (a routing ceiling). A project may require only labels within
    // it. Null/absent = unrestricted. Stored as a JSON array (matches the runtime's
    // `required_labels` convention).
    version: 16,
    name: "workspace-allowed-labels",
    up(db) {
      if (hasTable(db, "workspaces") && !hasColumn(db, "workspaces", "allowed_labels")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN allowed_labels TEXT");
      }
    },
  },
  {
    // an artifact storage quota (bytes) for a workspace. When its
    // stored artifacts exceed this, subsequent runs stop collecting artifacts
    // (best-effort, audited) — existing data is untouched (that's retention's job).
    version: 17,
    name: "workspace-artifact-quota",
    up(db) {
      if (hasTable(db, "workspaces") && !hasColumn(db, "workspaces", "artifact_quota_bytes")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN artifact_quota_bytes INTEGER");
      }
    },
  },
  {
    version: 18,
    name: "workspace-audit-scope",
    up(db) {
      if (hasTable(db, "audit")) {
        if (!hasColumn(db, "audit", "workspace_id")) db.exec("ALTER TABLE audit ADD COLUMN workspace_id TEXT");
        db.exec("CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit(workspace_id, seq DESC)");
      }
    },
  },
  {
    version: 19,
    name: "workspace-runs-index",
    up(db) {
      // Backs the workspace-scoped Runs index.
      if (hasTable(db, "runs")) db.exec("CREATE INDEX IF NOT EXISTS idx_runs_workspace_started ON runs(workspace_id, started_at DESC)");
    },
  },
  {
    version: 20,
    name: "drop-project-secrets",
    up(db) {
      // Env-var project secrets removed in favor of typed project-scoped
      // credentials. Drops the legacy table on existing installs.
      db.exec("DROP TABLE IF EXISTS secrets");
    },
  },
  {
    // provider-neutral source-control integration foundation.
    // Four workspace-scoped tables — installations, discovered repositories,
    // project↔repository links (with the trigger policy), and webhook deliveries.
    // Sensitive material is never stored here: installations hold credential
    // references only; the credential system owns the secrets.
    version: 21,
    name: "source-control-provider",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS provider_installations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_installation_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        account_login TEXT NOT NULL,
        account_type TEXT NOT NULL,
        base_url TEXT,
        state TEXT NOT NULL,
        permissions_json TEXT NOT NULL,
        repository_selection TEXT NOT NULL,
        credential_id TEXT,
        webhook_secret_credential_id TEXT,
        created_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_sync_at INTEGER
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_provider_installations_workspace ON provider_installations(workspace_id, created_at ASC)");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_installations_identity ON provider_installations(provider, COALESCE(base_url, ''), provider_installation_id)");

      db.exec(`CREATE TABLE IF NOT EXISTS provider_repositories (
        id TEXT PRIMARY KEY,
        installation_id TEXT NOT NULL,
        provider_repository_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        full_name TEXT NOT NULL,
        clone_url TEXT NOT NULL,
        web_url TEXT NOT NULL,
        default_branch TEXT,
        visibility TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL,
        last_synced_at INTEGER NOT NULL,
        UNIQUE(installation_id, provider_repository_id)
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_provider_repositories_installation ON provider_repositories(installation_id, full_name ASC)");

      db.exec(`CREATE TABLE IF NOT EXISTS project_repository_links (
        project_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        provider_repository_id TEXT NOT NULL,
        default_branch TEXT,
        pipeline_path TEXT NOT NULL,
        triggers_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      // Reject a repository linked to more than one project in the same workspace
      // (avoids ambiguous webhook routing).
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_repository_links_repo ON project_repository_links(workspace_id, installation_id, provider_repository_id)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_repository_links_lookup ON project_repository_links(installation_id, provider_repository_id)");

      db.exec(`CREATE TABLE IF NOT EXISTS provider_deliveries (
        id TEXT PRIMARY KEY,
        installation_id TEXT,
        provider TEXT NOT NULL,
        provider_delivery_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        signature_valid INTEGER NOT NULL,
        status TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        processed_at INTEGER,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        UNIQUE(provider, provider_delivery_id)
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_provider_deliveries_installation ON provider_deliveries(installation_id, received_at DESC)");
    },
  },
  {
    // source context on provider-triggered runs + the stored
    // normalized event on deliveries (for idempotent re-processing). The event
    // SHA/head ref reuse the existing git_sha/git_branch columns.
    version: 22,
    name: "run-source-context",
    up(db) {
      if (hasTable(db, "runs")) {
        for (const [col, type] of [
          ["sc_provider", "TEXT"],
          ["sc_repository_id", "TEXT"],
          ["sc_event_type", "TEXT"],
          ["sc_ref", "TEXT"],
          ["sc_change_number", "INTEGER"],
          ["sc_delivery_id", "TEXT"],
        ] as const) {
          if (!hasColumn(db, "runs", col)) db.exec(`ALTER TABLE runs ADD COLUMN ${col} ${type}`);
        }
        db.exec("CREATE INDEX IF NOT EXISTS idx_runs_delivery ON runs(sc_delivery_id)");
      }
      if (hasTable(db, "provider_deliveries") && !hasColumn(db, "provider_deliveries", "event_json")) {
        db.exec("ALTER TABLE provider_deliveries ADD COLUMN event_json TEXT");
      }
    },
  },
  {
    // the last provider status state reported for a run, so status
    // reporting to the triggering commit is idempotent and convergent.
    version: 23,
    name: "run-status-reported",
    up(db) {
      if (hasTable(db, "runs") && !hasColumn(db, "runs", "sc_status_state")) {
        db.exec("ALTER TABLE runs ADD COLUMN sc_status_state TEXT");
      }
    },
  },
  {
    // single-use OAuth/App install-state nonces — a replayed
    // provider callback is rejected once the nonce is consumed.
    version: 24,
    name: "install-state-nonce",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS install_state_consumed (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_install_state_expires ON install_state_consumed(expires_at)");
    },
  },
  {
    // Source-control provider *apps*: the instance-level GitHub App /
    // GitLab OAuth-app registration, moved out of the config file into an
    // admin-managed, DB-backed resource so the provider registry is built from the
    // DB and rebuilt at runtime when an admin saves. One row per provider name.
    // Secrets (private key, webhook secret, client secret) are never stored here —
    // only `secret_credential_id`, an instance-scoped encrypted credential.
    version: 25,
    name: "source-control-provider-configs",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS source_control_provider_configs (
        provider TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        app_id TEXT,
        app_slug TEXT,
        client_id TEXT,
        base_url TEXT,
        secret_credential_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
    },
  },
  {
    // auto-onboarding (scan an org, onboard its repos and branches automatically): a project
    // gains a *branch* dimension so one repo can host many "branch-projects", and an
    // installation carries the scan config. `managed=1` marks scan-owned links (the
    // only ones auto-pruned); manual repo-level links stay `branch NULL, managed 0`.
    version: 26,
    name: "source-control-auto-onboarding",
    up(db) {
      if (hasTable(db, "project_repository_links")) {
        if (!hasColumn(db, "project_repository_links", "branch")) db.exec("ALTER TABLE project_repository_links ADD COLUMN branch TEXT");
        if (!hasColumn(db, "project_repository_links", "managed")) db.exec("ALTER TABLE project_repository_links ADD COLUMN managed INTEGER NOT NULL DEFAULT 0");
        if (!hasColumn(db, "project_repository_links", "last_scan_sha")) db.exec("ALTER TABLE project_repository_links ADD COLUMN last_scan_sha TEXT");
        // Replace the one-link-per-repo unique index with one that includes the branch,
        // so branch-projects coexist (and a legacy repo-level link with branch NULL stays).
        db.exec("DROP INDEX IF EXISTS idx_repository_links_repo");
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_repository_links_repo ON project_repository_links(workspace_id, installation_id, provider_repository_id, COALESCE(branch, ''))");
      }
      if (hasTable(db, "provider_installations")) {
        if (!hasColumn(db, "provider_installations", "auto_scan_enabled")) db.exec("ALTER TABLE provider_installations ADD COLUMN auto_scan_enabled INTEGER NOT NULL DEFAULT 0");
        if (!hasColumn(db, "provider_installations", "pipeline_path")) db.exec("ALTER TABLE provider_installations ADD COLUMN pipeline_path TEXT");
        if (!hasColumn(db, "provider_installations", "branch_filter")) db.exec("ALTER TABLE provider_installations ADD COLUMN branch_filter TEXT");
        if (!hasColumn(db, "provider_installations", "last_scan_at")) db.exec("ALTER TABLE provider_installations ADD COLUMN last_scan_at INTEGER");
      }
    },
  },
  {
    version: 27,
    name: "user-ui-locale",
    up(db) {
      if (hasTable(db, "users") && !hasColumn(db, "users", "locale")) db.exec("ALTER TABLE users ADD COLUMN locale TEXT");
    },
  },
  {
    // multiple app configurations: multiple app configs per provider. The provider-config
    // table gains a surrogate `id` PK (provider becomes non-unique) so two GitHub /
    // GitLab apps can coexist; installations and provider-triggered runs gain a
    // `config_id` so a webhook/checkout/status can be attributed to the *specific*
    // app it belongs to. Existing single configs backfill `id = provider`, keeping
    // ids stable/human-legible and the legacy no-configId webhook route working.
    version: 28,
    name: "source-control-multi-config",
    up(db) {
      // provider-config: rebuild with id PK + label (SQLite can't alter a PK in place).
      if (hasTable(db, "source_control_provider_configs") && !hasColumn(db, "source_control_provider_configs", "id")) {
        db.exec(`CREATE TABLE source_control_provider_configs_new (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          label TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          app_id TEXT,
          app_slug TEXT,
          client_id TEXT,
          base_url TEXT,
          secret_credential_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
        // Backfill id = provider for the one existing row per provider.
        db.exec(`INSERT INTO source_control_provider_configs_new
          (id, provider, label, enabled, app_id, app_slug, client_id, base_url, secret_credential_id, created_at, updated_at)
          SELECT provider, provider, NULL, enabled, app_id, app_slug, client_id, base_url, secret_credential_id, created_at, updated_at
          FROM source_control_provider_configs`);
        db.exec("DROP TABLE source_control_provider_configs");
        db.exec("ALTER TABLE source_control_provider_configs_new RENAME TO source_control_provider_configs");
        db.exec("CREATE INDEX IF NOT EXISTS idx_scpc_provider ON source_control_provider_configs(provider)");
      }
      // installations: attribute each to its app config; identity index keys on config_id.
      if (hasTable(db, "provider_installations")) {
        if (!hasColumn(db, "provider_installations", "config_id")) {
          db.exec("ALTER TABLE provider_installations ADD COLUMN config_id TEXT");
        }
        db.exec("UPDATE provider_installations SET config_id = provider WHERE config_id IS NULL");
        db.exec("DROP INDEX IF EXISTS idx_provider_installations_identity");
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_installations_identity ON provider_installations(COALESCE(config_id, provider), COALESCE(base_url, ''), provider_installation_id)");
      }
      // provider-triggered runs: carry the config id so checkout/status resolve the app.
      if (hasTable(db, "runs")) {
        if (!hasColumn(db, "runs", "sc_config_id")) db.exec("ALTER TABLE runs ADD COLUMN sc_config_id TEXT");
        db.exec("UPDATE runs SET sc_config_id = sc_provider WHERE sc_config_id IS NULL AND sc_provider IS NOT NULL");
      }
    },
  },
  {
    // MFA: method-neutral second-factor storage, single-use recovery codes,
    // short-lived login challenges, and session assurance (auth method + MFA freshness).
    // Existing sessions migrate as password-authenticated with no false MFA assurance.
    version: 29,
    name: "multi-factor-auth",
    up(db) {
      if (hasTable(db, "sessions")) {
        if (!hasColumn(db, "sessions", "auth_method")) db.exec("ALTER TABLE sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'password'");
        if (!hasColumn(db, "sessions", "authenticated_at")) {
          db.exec("ALTER TABLE sessions ADD COLUMN authenticated_at INTEGER NOT NULL DEFAULT 0");
          db.exec("UPDATE sessions SET authenticated_at = created_at WHERE authenticated_at = 0");
        }
        if (!hasColumn(db, "sessions", "mfa_verified_at")) db.exec("ALTER TABLE sessions ADD COLUMN mfa_verified_at INTEGER");
        if (!hasColumn(db, "sessions", "mfa_enrollment_required")) db.exec("ALTER TABLE sessions ADD COLUMN mfa_enrollment_required INTEGER NOT NULL DEFAULT 0");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS user_mfa_methods (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        secret_enc TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        verified_at INTEGER,
        pending_expires_at INTEGER,
        last_used_counter INTEGER,
        UNIQUE(user_id, kind),
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS user_mfa_recovery_codes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        code_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        used_at INTEGER,
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_mfa_recovery_user ON user_mfa_recovery_codes(user_id)");
      db.exec(`CREATE TABLE IF NOT EXISTS auth_challenges (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_auth_challenges_user ON auth_challenges(user_id)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_auth_challenges_expiry ON auth_challenges(expires_at)");
    },
  },
  {
    version: 30,
    name: "outbound-proxy",
    up(db) {
      // Single-row fleet-default proxy config. Default-off; absence or
      // enabled=0 means direct connections, so upgrading changes no egress behavior.
      db.exec(`CREATE TABLE IF NOT EXISTS outbound_proxy (
        id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        url TEXT,
        username TEXT,
        password_enc TEXT,
        no_proxy TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT 'ui',
        revision INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL DEFAULT ''
      )`);
    },
  },
  {
    version: 31,
    name: "worker-proxy-diagnostics",
    up(db) {
      // Per-worker outbound-proxy mode + active revision so the fleet
      // view can spot workers still on a prior revision. Nullable → legacy rows fine.
      if (hasTable(db, "workers")) {
        if (!hasColumn(db, "workers", "proxy_mode")) db.exec("ALTER TABLE workers ADD COLUMN proxy_mode TEXT");
        if (!hasColumn(db, "workers", "proxy_revision")) db.exec("ALTER TABLE workers ADD COLUMN proxy_revision INTEGER");
      }
    },
  },
  {
    // Case-insensitive username uniqueness: self-registration + admin
    // create/rename need a DB-level guard against concurrent duplicate names, not
    // just a service precheck. Mirrors the existing lower(email) index.
    version: 32,
    name: "user-name-ci-unique",
    up(db) {
      // Fail loudly (never rename/delete an identity) if the existing data already
      // has case-insensitive duplicate names — the operator must resolve it.
      const dups = db.prepare("SELECT lower(name) AS n, COUNT(*) AS c FROM users GROUP BY lower(name) HAVING c > 1").all() as Array<{ n: string; c: number }>;
      if (dups.length > 0) {
        throw new Error(`cannot enforce case-insensitive username uniqueness: duplicate names exist (${dups.map((d) => d.n).join(", ")}). Rename or remove the conflicting users, then restart.`);
      }
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_name ON users(lower(name))");
    },
  },
  {
    // GitHub Checks API: persist the provider check-run id so a later state change
    // updates the same check run (vs. plain commit statuses, keyed by context).
    version: 33,
    name: "run-check-run-id",
    up(db) {
      if (hasTable(db, "runs") && !hasColumn(db, "runs", "sc_check_run_id")) {
        db.exec("ALTER TABLE runs ADD COLUMN sc_check_run_id text");
      }
    },
  },
  {
    // Workspace-scoped service accounts: a non-null value confines the account to
    // that single workspace (its effective permissions collapse to workspace:read);
    // null = a global account (all existing users).
    version: 34,
    name: "user-workspace-scope",
    up(db) {
      if (!hasColumn(db, "users", "workspace_scope")) {
        db.exec("ALTER TABLE users ADD COLUMN workspace_scope text");
      }
    },
  },
  {
    // Per-PR auto-onboarding + org-member→workspace-member mapping:
    //  - `discover_pull_requests` / `sync_members`: opt-in installation toggles
    //    (independent of `auto_scan_enabled`, both off by default).
    //  - `workspace_members.managed`: marks a membership owned by member-sync so a
    //    departing org member is removed while manual grants are never touched (the
    //    member analogue of `project_repository_links.managed`).
    //  - `user_external_identities`: a provider user id proven via the OAuth
    //    account-link flow, matched by member-sync (never auto-created users).
    version: 35,
    name: "pr-discovery-and-member-sync",
    up(db) {
      if (hasTable(db, "provider_installations")) {
        if (!hasColumn(db, "provider_installations", "discover_pull_requests")) db.exec("ALTER TABLE provider_installations ADD COLUMN discover_pull_requests INTEGER NOT NULL DEFAULT 0");
        if (!hasColumn(db, "provider_installations", "sync_members")) db.exec("ALTER TABLE provider_installations ADD COLUMN sync_members INTEGER NOT NULL DEFAULT 0");
      }
      if (hasTable(db, "workspace_members") && !hasColumn(db, "workspace_members", "managed")) {
        db.exec("ALTER TABLE workspace_members ADD COLUMN managed INTEGER NOT NULL DEFAULT 0");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS user_external_identities (
        config_id text NOT NULL,
        provider text NOT NULL,
        provider_user_id text NOT NULL,
        user_id text NOT NULL,
        login text NOT NULL,
        verified_at bigint NOT NULL,
        PRIMARY KEY (config_id, provider_user_id)
      )`);
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_user_external_identities_user ON user_external_identities(config_id, user_id)");
    },
  },
  {
    // `runs.kind` distinguishes a normal run (null/"run") from a "validation"
    // dry-run that stops after the recording pass and never executes stages.
    // Stamped at enqueue so it survives the claim to the worker.
    version: 36,
    name: "run-kind",
    up(db) {
      if (hasTable(db, "runs") && !hasColumn(db, "runs", "kind")) {
        db.exec("ALTER TABLE runs ADD COLUMN kind text");
      }
    },
  },
  {
    // Immutable per-project config revision history: one snapshot row per
    // create/update, so the UI can list/diff/restore past configurations.
    version: 37,
    name: "project-config-versions",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS project_config_versions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id text NOT NULL,
        workspace_id text,
        at bigint NOT NULL,
        actor text NOT NULL,
        config text NOT NULL
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_pcv_project ON project_config_versions(project_id, seq DESC)");
    },
  },
  {
    // User notifications: a durable outbox of domain events
    // (notification_events, deduped by dedupe_key), per-user inbox rows
    // (notifications, one per event+user), and preference/subscription rules.
    // The preferences PK uses '' (not NULL) for "any workspace"/"any event type"
    // so the composite key stays unique in both SQLite and Postgres; user_id '*'
    // rows hold workspace defaults.
    version: 38,
    name: "notifications",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS notification_events (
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
        processing_attempts INTEGER NOT NULL DEFAULT 0,
        last_error text
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_nevents_unprocessed ON notification_events(processed_at, occurred_at)");
      db.exec(`CREATE TABLE IF NOT EXISTS notifications (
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
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC)");
      db.exec(`CREATE TABLE IF NOT EXISTS notification_preferences (
        user_id text NOT NULL,
        workspace_id text NOT NULL DEFAULT '',
        category text NOT NULL,
        event_type text NOT NULL DEFAULT '',
        in_app_mode text NOT NULL,
        email_mode text NOT NULL,
        updated_at bigint NOT NULL,
        PRIMARY KEY(user_id, workspace_id, category, event_type)
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS notification_subscriptions (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        workspace_id text NOT NULL,
        resource_type text NOT NULL,
        resource_id text NOT NULL,
        event_filter_json text NOT NULL,
        created_at bigint NOT NULL,
        UNIQUE(user_id, resource_type, resource_id)
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_nsubs_resource ON notification_subscriptions(resource_type, resource_id)");
    },
  },
  {
    // Email delivery: notification addresses become deliverable
    // only once verified (users.email_verified_at; nulled when the email
    // changes), and each outbound email is a durable notification_deliveries
    // row — lease-claimed, retried with backoff, idempotent per
    // `<notification>:<channel>` key.
    version: 39,
    name: "email-delivery",
    up(db) {
      if (hasTable(db, "users") && !hasColumn(db, "users", "email_verified_at")) {
        db.exec("ALTER TABLE users ADD COLUMN email_verified_at bigint");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS notification_deliveries (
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
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at bigint,
        delivered_at bigint,
        provider_message_id text,
        last_error_code text,
        last_error text
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_ndeliv_due ON notification_deliveries(state, scheduled_at)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_ndeliv_notification ON notification_deliveries(notification_id)");
    },
  },
  {
    // Digest scheduling: per-user timezone + daily digest hour,
    // and the digest grouping table — digest_key is `<userId>:<windowCloseMs>`
    // so the due-window epoch is parsed from the key (no redundant column).
    version: 40,
    name: "notification-digests",
    up(db) {
      if (hasTable(db, "users")) {
        if (!hasColumn(db, "users", "timezone")) db.exec("ALTER TABLE users ADD COLUMN timezone text");
        if (!hasColumn(db, "users", "digest_hour")) db.exec("ALTER TABLE users ADD COLUMN digest_hour INTEGER");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS notification_digest_items (
        digest_key text NOT NULL,
        notification_id text NOT NULL,
        added_at bigint NOT NULL,
        PRIMARY KEY (digest_key, notification_id)
      )`);
    },
  },
  {
    // Workspace notification channels: admin-configured outbound
    // webhooks (generic JSON / Slack / Teams incoming-webhook payloads). The URL
    // is encrypted at rest (Slack webhook URLs are bearer secrets).
    version: 41,
    name: "notification-channels",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS notification_channels (
        id text PRIMARY KEY,
        workspace_id text NOT NULL,
        name text NOT NULL,
        format text NOT NULL,
        url_enc text NOT NULL,
        events_json text NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at bigint NOT NULL,
        last_delivery_at bigint,
        last_error text
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_nchan_workspace ON notification_channels(workspace_id)");
    },
  },
  {
    // Single-row fleet-default SMTP config, moved from
    // config-as-code to admin-editable DB config. Default-off; the password is
    // stored only as an encrypted blob. Absence means email is disabled.
    version: 42,
    name: "smtp-config",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS smtp_config (
        id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        host TEXT,
        port INTEGER NOT NULL DEFAULT 587,
        tls TEXT NOT NULL DEFAULT 'starttls',
        username TEXT,
        password_enc TEXT,
        from_address TEXT,
        reply_to TEXT,
        external_base_url TEXT,
        timeout_ms INTEGER NOT NULL DEFAULT 15000,
        max_attempts INTEGER NOT NULL DEFAULT 8,
        rate_limits_json TEXT,
        source TEXT NOT NULL DEFAULT 'ui',
        revision INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL DEFAULT ''
      )`);
    },
  },
  {
    // One managed project per repo. Auto-onboarding used to create a managed project
    // per branch (`repo@branch`) and per PR (`repo#N`); collapse each repo's managed
    // links into ONE repo-level link (branch NULL, repo-wide triggers), merging run
    // history onto a single survivor project and archiving the duplicates. Then revert
    // the unique index to one-link-per-repo (its pre-v26 form). Set-based + idempotent.
    version: 43,
    name: "one-project-per-repo",
    up(db) {
      if (!hasTable(db, "project_repository_links") || !hasTable(db, "runs") || !hasTable(db, "projects")) return;
      // Survivor per (workspace, installation, repo) that has any MANAGED link: prefer an existing
      // branch-NULL link (a manual repo-level link, if any, wins so we never clobber it), else the
      // oldest link. Chosen over ALL links so a pre-existing repo-level link becomes the survivor.
      db.exec("DROP TABLE IF EXISTS _survivor");
      db.exec(`CREATE TEMP TABLE _survivor AS
        SELECT DISTINCT l.workspace_id, l.installation_id, l.provider_repository_id,
          (SELECT l2.project_id FROM project_repository_links l2
             WHERE l2.workspace_id = l.workspace_id
               AND l2.installation_id = l.installation_id
               AND l2.provider_repository_id = l.provider_repository_id
             ORDER BY (l2.branch IS NULL) DESC, l2.managed ASC, l2.created_at ASC LIMIT 1) AS survivor_project
        FROM project_repository_links l WHERE l.managed = 1`);
      // loser_project -> survivor_project for every MANAGED link that isn't the survivor (a manual
      // link is never a loser: if one exists it's branch-NULL and is the survivor).
      db.exec("DROP TABLE IF EXISTS _merge");
      db.exec(`CREATE TEMP TABLE _merge AS
        SELECT l.project_id AS loser_project, s.survivor_project
        FROM project_repository_links l
        JOIN _survivor s ON s.workspace_id = l.workspace_id
          AND s.installation_id = l.installation_id
          AND s.provider_repository_id = l.provider_repository_id
        WHERE l.managed = 1 AND l.project_id <> s.survivor_project`);
      // Merge history onto the survivor, archive + unlink the losers.
      db.exec("UPDATE runs SET project_id = (SELECT survivor_project FROM _merge WHERE loser_project = runs.project_id) WHERE project_id IN (SELECT loser_project FROM _merge)");
      db.exec("UPDATE projects SET archived = 1 WHERE id IN (SELECT loser_project FROM _merge)");
      db.exec("DELETE FROM project_repository_links WHERE project_id IN (SELECT loser_project FROM _merge)");
      // Normalize the survivor to a repo-level link — but ONLY if it's a managed link (never
      // rewrite a manual link's triggers/name). branch NULL, repo-wide triggers, reset tip cursor.
      db.exec(`UPDATE project_repository_links SET branch = NULL, last_scan_sha = NULL,
          triggers_json = '{"push":{"branches":["**"]},"pullRequest":{"actions":["opened","synchronize","reopened"]}}'
        WHERE managed = 1 AND project_id IN (SELECT survivor_project FROM _survivor)`);
      db.exec(`UPDATE projects SET name = CASE
          WHEN instr(name, '@') > 0 AND (instr(name, '#') = 0 OR instr(name, '@') < instr(name, '#')) THEN substr(name, 1, instr(name, '@') - 1)
          WHEN instr(name, '#') > 0 THEN substr(name, 1, instr(name, '#') - 1)
          ELSE name END
        WHERE id IN (SELECT survivor_project FROM _survivor WHERE survivor_project IN (SELECT project_id FROM project_repository_links WHERE managed = 1))`);
      db.exec("DROP TABLE IF EXISTS _merge");
      db.exec("DROP TABLE IF EXISTS _survivor");
      // Back to one link per repo (the pre-v26 index form) — losers are gone, so this holds.
      db.exec("DROP INDEX IF EXISTS idx_repository_links_repo");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_repository_links_repo ON project_repository_links(workspace_id, installation_id, provider_repository_id)");
    },
  },
  {
    // Human-readable project slugs (unique per workspace) for pretty run URLs, and
    // per-project sequential run numbers (`#N`, restarting at 1 per project) so a
    // shareable URL reads `/w/<ws>/projects/<slug>/runs/42`. Project-less runs keep
    // a null run_number.
    version: 44,
    name: "project-slugs-and-run-numbers",
    up(db) {
      if (hasTable(db, "projects")) {
        if (!hasColumn(db, "projects", "slug")) db.exec("ALTER TABLE projects ADD COLUMN slug TEXT");
        if (!hasColumn(db, "projects", "run_counter")) db.exec("ALTER TABLE projects ADD COLUMN run_counter INTEGER NOT NULL DEFAULT 0");
        // Backfill slugs from names, unique within each workspace. Seed `taken` with
        // any already-assigned slugs so a partial re-run stays idempotent.
        const taken = new Map<string, Set<string>>();
        const seed = (ws: string): Set<string> => {
          let s = taken.get(ws);
          if (!s) taken.set(ws, (s = new Set<string>()));
          return s;
        };
        for (const r of db.prepare("SELECT workspace_id, slug FROM projects WHERE slug IS NOT NULL").all() as Array<{ workspace_id: unknown; slug: unknown }>) {
          seed(String(r.workspace_id ?? "")).add(String(r.slug));
        }
        const upd = db.prepare("UPDATE projects SET slug = ? WHERE id = ?");
        for (const r of db.prepare("SELECT id, name, workspace_id FROM projects WHERE slug IS NULL ORDER BY created_at ASC, id ASC").all() as Array<{ id: unknown; name: unknown; workspace_id: unknown }>) {
          const set = seed(String(r.workspace_id ?? ""));
          const slug = uniqueSlug(slugifyName(String(r.name)), set);
          set.add(slug);
          upd.run(slug, String(r.id));
        }
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_workspace_slug ON projects(workspace_id, slug)");
      }
      if (hasTable(db, "runs")) {
        if (!hasColumn(db, "runs", "run_number")) db.exec("ALTER TABLE runs ADD COLUMN run_number INTEGER");
        db.exec(`WITH numbered AS (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY started_at ASC, id ASC) AS n
            FROM runs WHERE project_id IS NOT NULL
          )
          UPDATE runs SET run_number = (SELECT n FROM numbered WHERE numbered.id = runs.id)
          WHERE project_id IS NOT NULL AND run_number IS NULL`);
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_project_number ON runs(project_id, run_number) WHERE run_number IS NOT NULL");
      }
      if (hasTable(db, "projects") && hasTable(db, "runs")) {
        db.exec("UPDATE projects SET run_counter = COALESCE((SELECT MAX(run_number) FROM runs WHERE runs.project_id = projects.id), 0)");
      }
    },
  },
  {
    // Repo-name-only project names. Auto-onboarded (managed) projects were named
    // `owner/repo`; the workspace already scopes the org, so rename them to just the
    // repo name and re-slug (unique per workspace). Manual projects are untouched.
    version: 45,
    name: "repo-name-only-project-names",
    up(db) {
      if (!hasTable(db, "projects") || !hasTable(db, "project_repository_links")) return;
      const managed = db
        .prepare(
          `SELECT id, name, workspace_id FROM projects
           WHERE name LIKE '%/%' AND id IN (SELECT project_id FROM project_repository_links WHERE managed = 1)
           ORDER BY created_at ASC, id ASC`,
        )
        .all() as Array<{ id: unknown; name: unknown; workspace_id: unknown }>;
      if (managed.length === 0) return;
      // Slugs already taken per workspace, so a re-slug never collides.
      const taken = new Map<string, Set<string>>();
      for (const r of db.prepare("SELECT workspace_id, slug FROM projects WHERE slug IS NOT NULL").all() as Array<{ workspace_id: unknown; slug: unknown }>) {
        const ws = String(r.workspace_id ?? "");
        if (!taken.has(ws)) taken.set(ws, new Set<string>());
        taken.get(ws)!.add(String(r.slug));
      }
      const upd = db.prepare("UPDATE projects SET name = ?, slug = ? WHERE id = ?");
      for (const r of managed) {
        const full = String(r.name);
        const repoName = full.slice(full.lastIndexOf("/") + 1);
        if (repoName === "") continue;
        const ws = String(r.workspace_id ?? "");
        if (!taken.has(ws)) taken.set(ws, new Set<string>());
        const set = taken.get(ws)!;
        const slug = uniqueSlug(slugifyName(repoName), set);
        set.add(slug);
        upd.run(repoName, slug, String(r.id));
      }
    },
  },
  {
    // Admin-authored, instance-wide announcements shown as Markdown banners to
    // every signed-in user. Optional schedule window (starts_at/ends_at, epoch ms).
    version: 46,
    name: "announcements",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS announcements (
        id text PRIMARY KEY,
        body text NOT NULL,
        level text NOT NULL DEFAULT 'info',
        enabled INTEGER NOT NULL DEFAULT 1,
        dismissible INTEGER NOT NULL DEFAULT 1,
        starts_at bigint,
        ends_at bigint,
        created_at bigint NOT NULL,
        updated_at bigint NOT NULL,
        created_by text NOT NULL DEFAULT '',
        updated_by text NOT NULL DEFAULT ''
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_announcements_enabled ON announcements(enabled)");
    },
  },
  {
    // Announcement title (optional heading), priority (ordering), and role
    // targeting (`target_roles` JSON array; `[]` = everyone).
    version: 47,
    name: "announcement-title-priority-roles",
    up(db) {
      if (!hasTable(db, "announcements")) return;
      if (!hasColumn(db, "announcements", "title")) db.exec("ALTER TABLE announcements ADD COLUMN title text");
      if (!hasColumn(db, "announcements", "priority")) db.exec("ALTER TABLE announcements ADD COLUMN priority integer NOT NULL DEFAULT 0");
      if (!hasColumn(db, "announcements", "target_roles")) db.exec("ALTER TABLE announcements ADD COLUMN target_roles text NOT NULL DEFAULT '[]'");
    },
  },
  {
    // Provider account/namespace avatar URL on installations (nullable; hotlinked
    // by the web UI, never downloaded).
    version: 48,
    name: "installation-avatar",
    up(db) {
      if (!hasTable(db, "provider_installations")) return;
      if (!hasColumn(db, "provider_installations", "avatar_url")) db.exec("ALTER TABLE provider_installations ADD COLUMN avatar_url text");
    },
  },
  {
    // Commit metadata for the commit-history feature, keyed by the provider's
    // own repository id (matches project_repository_links.provider_repository_id).
    version: 49,
    name: "commits",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS commits (
        provider_repository_id TEXT NOT NULL,
        sha TEXT NOT NULL,
        message TEXT NOT NULL,
        author_name TEXT,
        author_email TEXT,
        authored_at INTEGER,
        fetched_at INTEGER NOT NULL,
        PRIMARY KEY (provider_repository_id, sha)
      )`);
    },
  },
];

/** The id of the auto-created Default workspace every install starts with. */
export const DEFAULT_WORKSPACE_ID = "ws-default";

export const LATEST_SCHEMA_VERSION = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);

/** The database's current schema version (`PRAGMA user_version`, 0 if unset). */
export function schemaVersion(db: MigratableDb): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return row?.user_version ?? 0;
}

/** Apply every migration newer than the database's current version, each in its
 * own transaction, stamping `user_version` as it goes. Idempotent: a database
 * already at the latest version applies nothing. The migration list is injectable
 * for testing; production callers use the default {@link MIGRATIONS}. */
export function runMigrations(db: MigratableDb, migrations: readonly Migration[] = MIGRATIONS): MigrationReport {
  const from = schemaVersion(db);
  const applied: string[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (m.version <= from) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      m.up(db);
      // user_version cannot be parameterized; m.version is a controlled integer.
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`migration ${m.version} (${m.name}) failed: ${reason}`);
    }
    applied.push(`${m.version}:${m.name}`);
  }
  return { from, to: schemaVersion(db), applied };
}
