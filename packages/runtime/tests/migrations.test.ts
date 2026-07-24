import { describe, it, expect, afterEach } from "vitest";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore } from "../src/store.js";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, runMigrations, schemaVersion, type MigratableDb } from "../src/migrations.js";

const require = createRequire(import.meta.url);

/** The migration list up to (and including) v42 — the pre-one-project-per-repo era. */
const MIGRATIONS_UP_TO_42 = () => MIGRATIONS.filter((m) => m.version <= 42);

// node:sqlite is flag-gated (the runtime vitest config passes the flag to forks).
function openRaw(path = ":memory:"): MigratableDb & { close(): void } {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  return new DatabaseSync(path) as unknown as MigratableDb & { close(): void };
}

function columns(db: MigratableDb, table: string): string[] {
  return (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>).map((r) => r.name);
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("runMigrations", () => {
  it("brings a fresh database to the latest version with the full schema", () => {
    const db = openRaw();
    const report = runMigrations(db);

    expect(report.from).toBe(0);
    expect(report.to).toBe(LATEST_SCHEMA_VERSION);
    expect(report.applied).toEqual(["1:baseline", "2:worker-protocol-and-meta", "3:artifacts", "4:password-auth-sessions", "5:user-kind-service-accounts", "6:user-login-email", "7:credentials", "8:run-and-project-routing", "9:worker-capabilities", "10:worker-trust-identities", "11:scheduling-priority-concurrency", "12:scale0-hot-path-indexes", "13:workspaces", "14:workspace-concurrency", "15:workspace-retention", "16:workspace-allowed-labels", "17:workspace-artifact-quota", "18:workspace-audit-scope", "19:workspace-runs-index", "20:drop-project-secrets", "21:source-control-provider", "22:run-source-context", "23:run-status-reported", "24:install-state-nonce", "25:source-control-provider-configs", "26:source-control-auto-onboarding", "27:user-ui-locale", "28:source-control-multi-config", "29:multi-factor-auth", "30:outbound-proxy", "31:worker-proxy-diagnostics", "32:user-name-ci-unique", "33:run-check-run-id", "34:user-workspace-scope", "35:pr-discovery-and-member-sync", "36:run-kind", "37:project-config-versions", "38:notifications", "39:email-delivery", "40:notification-digests", "41:notification-channels", "42:smtp-config", "43:one-project-per-repo", "44:project-slugs-and-run-numbers", "45:repo-name-only-project-names", "46:announcements", "47:announcement-title-priority-roles", "48:installation-avatar", "49:commits"]);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);

    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining(["runs", "stages", "projects", "users", "sessions", "run_events", "run_plans", "credentials", "workers", "worker_identities", "audit", "meta", "artifacts", "provider_installations", "provider_repositories", "project_repository_links", "provider_deliveries", "install_state_consumed", "source_control_provider_configs", "outbound_proxy", "notification_events", "notifications", "notification_preferences", "notification_subscriptions", "notification_deliveries", "notification_digest_items", "notification_channels", "smtp_config", "announcements"]));
    expect(columns(db, "runs")).toEqual(expect.arrayContaining(["project_id", "triggered_by", "worker_id", "leased_until", "cancel_requested", "sc_config_id"]));
    // announcements: base (v46) + title/priority/role targeting (v47).
    expect(columns(db, "announcements")).toEqual(expect.arrayContaining(["id", "title", "body", "level", "enabled", "dismissible", "priority", "target_roles", "starts_at", "ends_at"]));
    // multiple app configurations: config attribution + id-keyed provider configs (v28).
    expect(columns(db, "provider_installations")).toEqual(expect.arrayContaining(["config_id"]));
    expect(columns(db, "source_control_provider_configs")).toEqual(expect.arrayContaining(["id", "provider", "label"]));
    expect(columns(db, "users")).toEqual(expect.arrayContaining(["password_hash", "force_password_change", "kind", "locale", "workspace_scope"]));
    expect(columns(db, "sessions")).toEqual(expect.arrayContaining(["user_id", "token_hash", "expires_at", "auth_method", "authenticated_at", "mfa_verified_at", "mfa_enrollment_required"]));
    // MFA tables (v29).
    expect(tables).toEqual(expect.arrayContaining(["user_mfa_methods", "user_mfa_recovery_codes", "auth_challenges"]));
    expect(columns(db, "user_mfa_methods")).toEqual(expect.arrayContaining(["user_id", "kind", "state", "secret_enc", "last_used_counter"]));
    expect(columns(db, "workers")).toEqual(expect.arrayContaining(["protocol", "identity", "trusted", "trusted_labels"]));
    expect(columns(db, "audit")).toContain("workspace_id");
    db.close();
  });

  it("creates the hot-path indexes (v12)", () => {
    const db = openRaw();
    runMigrations(db);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        "idx_runs_status_leased",
        "idx_runs_started",
        "idx_runs_project_started",
        "idx_runs_worker_started",
        "idx_audit_target",
        "idx_audit_workspace",
      ]),
    );
    db.close();
  });

  it("is idempotent — a current database applies nothing", () => {
    const db = openRaw();
    runMigrations(db);
    const second = runMigrations(db);
    expect(second.from).toBe(LATEST_SCHEMA_VERSION);
    expect(second.applied).toEqual([]);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it("upgrades a pre-migration (v0) database, preserving its rows", () => {
    const db = openRaw();
    // The old shape: runs without the later columns, user_version still 0.
    db.exec(`CREATE TABLE runs (
      id TEXT PRIMARY KEY, pipeline TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL,
      finished_at INTEGER, duration_ms INTEGER, exit_code INTEGER, git_branch TEXT, git_sha TEXT
    )`);
    db.prepare("INSERT INTO runs (id, pipeline, status, started_at) VALUES (?, ?, ?, ?)").get("old1", "p", "success", 1);
    expect(schemaVersion(db)).toBe(0);

    const report = runMigrations(db);
    expect(report.from).toBe(0);
    expect(report.to).toBe(LATEST_SCHEMA_VERSION);
    expect(columns(db, "runs")).toEqual(expect.arrayContaining(["project_id", "triggered_by", "worker_id", "leased_until", "cancel_requested", "sc_config_id"]));

    const row = db.prepare("SELECT id, project_id FROM runs WHERE id = ?").get("old1") as { id: string; project_id: number | null };
    expect(row).toMatchObject({ id: "old1", project_id: null });
    db.close();
  });

  it("defaults a pre-service-accounts user to kind='human'", () => {
    const db = openRaw();
    // A database at the password-auth schema (v4), before the `kind` column existed.
    db.exec(`CREATE TABLE users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      password_hash TEXT, force_password_change INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
    db.prepare("INSERT INTO users (id, name, token_hash, role, created_at) VALUES (?, ?, ?, ?, ?)").get("u-old", "alice", "h", "admin", 1);
    db.exec("PRAGMA user_version = 4");

    runMigrations(db);
    expect(columns(db, "users")).toContain("kind");
    const row = db.prepare("SELECT kind FROM users WHERE id = ?").get("u-old") as { kind: string };
    expect(row.kind).toBe("human");
    db.close();
  });

  it("rolls back and does not stamp the version when a migration throws", () => {
    const db = openRaw();
    const bad = [{ version: 1, name: "boom", up() { throw new Error("nope"); } }];
    expect(() => runMigrations(db, bad)).toThrow(/migration 1 \(boom\) failed: nope/);
    expect(schemaVersion(db)).toBe(0);
    db.close();
  });

  it("v43 merges per-branch/PR managed projects into one repo project, reassigning runs", () => {
    const db = openRaw();
    // Migrate up to v42 (the branch-inclusive link index era), then seed the old per-branch shape.
    runMigrations(db, MIGRATIONS_UP_TO_42());
    const link = (projectId: string, branch: string, createdAt: number): void => {
      db.exec(`INSERT INTO projects (id, workspace_id, name, repo, branch, file, archived, created_at) VALUES ('${projectId}', 'ws', 'acme/api@${branch}', 'r', '${branch}', 'pipeline.ts', 0, ${createdAt})`);
      db.exec(`INSERT INTO project_repository_links (project_id, workspace_id, installation_id, provider_repository_id, pipeline_path, triggers_json, branch, managed, created_at, updated_at) VALUES ('${projectId}', 'ws', 'inst-1', '100', 'pipeline.ts', '{"push":{"branches":["${branch}"]}}', '${branch}', 1, ${createdAt}, ${createdAt})`);
    };
    link("p-main", "main", 10); // oldest → survivor
    link("p-dev", "dev", 20);
    db.exec("INSERT INTO projects (id, workspace_id, name, repo, branch, file, archived, created_at) VALUES ('p-pr', 'ws', 'acme/api#7', 'r', 'pr/7', 'pipeline.ts', 0, 30)");
    db.exec("INSERT INTO project_repository_links (project_id, workspace_id, installation_id, provider_repository_id, pipeline_path, triggers_json, branch, managed, created_at, updated_at) VALUES ('p-pr', 'ws', 'inst-1', '100', 'pipeline.ts', '{}', 'pr/7', 1, 30, 30)");
    // A run on each of the three projects.
    for (const [id, proj] of [["r1", "p-main"], ["r2", "p-dev"], ["r3", "p-pr"]]) {
      db.exec(`INSERT INTO runs (id, pipeline, status, started_at, project_id) VALUES ('${id}', 'p', 'success', 1, '${proj}')`);
    }

    const report = runMigrations(db); // applies v43 + v44 + v45
    expect(report.applied).toEqual(["43:one-project-per-repo", "44:project-slugs-and-run-numbers", "45:repo-name-only-project-names", "46:announcements", "47:announcement-title-priority-roles", "48:installation-avatar", "49:commits"]);

    // One managed link remains (the survivor), repo-level (branch NULL), repo-wide triggers.
    const links = db.prepare("SELECT project_id, branch, triggers_json FROM project_repository_links WHERE managed = 1").all() as Array<{ project_id: string; branch: string | null; triggers_json: string }>;
    expect(links).toHaveLength(1);
    expect(links[0]!.project_id).toBe("p-main");
    expect(links[0]!.branch).toBeNull();
    expect(JSON.parse(links[0]!.triggers_json)).toEqual({ push: { branches: ["**"] }, pullRequest: { actions: ["opened", "synchronize", "reopened"] } });
    // Survivor renamed: v43 strips the @branch suffix, then v45 strips the owner
    // prefix from the managed project — leaving just the repo name. Losers archived.
    expect((db.prepare("SELECT name FROM projects WHERE id='p-main'").get() as { name: string }).name).toBe("api");
    expect((db.prepare("SELECT archived FROM projects WHERE id='p-dev'").get() as { archived: number }).archived).toBe(1);
    expect((db.prepare("SELECT archived FROM projects WHERE id='p-pr'").get() as { archived: number }).archived).toBe(1);
    // All runs reassigned onto the survivor.
    const runProjects = (db.prepare("SELECT project_id FROM runs ORDER BY id").all() as Array<{ project_id: string }>).map((r) => r.project_id);
    expect(runProjects).toEqual(["p-main", "p-main", "p-main"]);
    // The unique index is now one-link-per-repo (no branch column).
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_repository_links_repo'").get() as { sql: string };
    expect(idx.sql).not.toMatch(/branch/);
    db.close();
  });

  it("v43 keeps a manual repo-level link as the survivor and merges managed branch-projects into it", () => {
    const db = openRaw();
    runMigrations(db, MIGRATIONS_UP_TO_42());
    // A manual repo-level link (branch NULL, managed 0) the user created...
    db.exec("INSERT INTO projects (id, workspace_id, name, repo, branch, file, archived, created_at) VALUES ('p-manual', 'ws', 'My API', 'r', NULL, 'pipeline.ts', 0, 5)");
    db.exec("INSERT INTO project_repository_links (project_id, workspace_id, installation_id, provider_repository_id, pipeline_path, triggers_json, branch, managed, created_at, updated_at) VALUES ('p-manual', 'ws', 'inst-1', '100', 'pipeline.ts', '{\"push\":{\"branches\":[\"main\"]}}', NULL, 0, 5, 5)");
    // ...plus an auto-onboarded managed branch-project for the same repo.
    db.exec("INSERT INTO projects (id, workspace_id, name, repo, branch, file, archived, created_at) VALUES ('p-mgd', 'ws', 'r/api@main', 'r', 'main', 'pipeline.ts', 0, 10)");
    db.exec("INSERT INTO project_repository_links (project_id, workspace_id, installation_id, provider_repository_id, pipeline_path, triggers_json, branch, managed, created_at, updated_at) VALUES ('p-mgd', 'ws', 'inst-1', '100', 'pipeline.ts', '{}', 'main', 1, 10, 10)");
    db.exec("INSERT INTO runs (id, pipeline, status, started_at, project_id) VALUES ('r1', 'p', 'success', 1, 'p-mgd')");

    runMigrations(db); // applies v43 — must not violate the repo-only unique index

    const links = db.prepare("SELECT project_id FROM project_repository_links").all() as Array<{ project_id: string }>;
    expect(links).toEqual([{ project_id: "p-manual" }]); // only the manual link remains
    // The manual link's triggers/name are untouched; the managed project is archived + its run moved.
    expect((db.prepare("SELECT name, triggers_json FROM projects p JOIN project_repository_links l ON l.project_id=p.id WHERE p.id='p-manual'").get() as { name: string; triggers_json: string })).toMatchObject({ name: "My API", triggers_json: '{"push":{"branches":["main"]}}' });
    expect((db.prepare("SELECT archived FROM projects WHERE id='p-mgd'").get() as { archived: number }).archived).toBe(1);
    expect((db.prepare("SELECT project_id FROM runs WHERE id='r1'").get() as { project_id: string }).project_id).toBe("p-manual");
    db.close();
  });

  it("openRunStore stamps the latest version on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-migrate-"));
    dirs.push(dir);
    const store = await openRunStore(join(dir, "state.db"));
    store.close();

    const db = openRaw(join(dir, "state.db"));
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });
});
