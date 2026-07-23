import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { PG_SCHEMA_VERSION, PG_TABLES, initPostgresSchema, openPostgresPool, openStore } from "../src/index.js";

// Real PostgreSQL via Testcontainers (Docker required). Set FW_SKIP_PG_TESTS=1 to
// skip in a Docker-less environment.
const SKIP = process.env.FW_SKIP_PG_TESTS === "1";

describe.skipIf(SKIP)("store-postgres baseline schema (real PostgreSQL)", () => {
  let container: StartedPostgreSqlContainer;
  let uri: string;
  let pool: Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    uri = container.getConnectionUri();
    pool = await initPostgresSchema(uri);
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it("creates every baseline table", async () => {
    const { rows } = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const tables = new Set(rows.map((r) => String(r.table_name)));
    for (const t of PG_TABLES) expect(tables.has(t)).toBe(true);
  });

  it("creates the hot-path indexes and the partial queue index", async () => {
    const { rows } = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public'");
    const indexes = new Set(rows.map((r) => String(r.indexname)));
    for (const idx of [
      "idx_runs_queued",
      "idx_runs_status_leased",
      "idx_runs_started",
      "idx_runs_project_started",
      "idx_runs_worker_started",
      "idx_audit_target",
      "idx_audit_workspace",
      "idx_credentials_scope_name",
      "idx_users_email",
    ]) {
      expect(indexes.has(idx)).toBe(true);
    }
  });

  it("is idempotent — applying the schema again is a no-op", async () => {
    await expect(initPostgresSchema(uri).then((p) => p.end())).resolves.toBeUndefined();
  });

  it("stamps the schema version and refuses to open a newer schema (rolling upgrade)", async () => {
    const { rows } = await pool.query("SELECT value FROM meta WHERE key = 'schema_version'");
    expect(rows[0]?.value).toBe(String(PG_SCHEMA_VERSION));
    // Simulate a newer server having migrated the DB past what this build knows.
    await pool.query("UPDATE meta SET value = '999' WHERE key = 'schema_version'");
    await expect(openStore({ databaseUrl: uri, sqlitePath: "/unused" })).rejects.toThrow(/schema is v999/);
    await pool.query("UPDATE meta SET value = $1 WHERE key = 'schema_version'", [String(PG_SCHEMA_VERSION)]); // restore for later tests
  });

  it("openStore({ databaseUrl }) returns a working Postgres RunStore", async () => {
    const store = await openStore({ databaseUrl: uri, sqlitePath: "/unused", statementTimeoutMs: 10_000 });
    try {
      await store.setMeta("select-probe", "ok");
      expect(await store.getMeta("select-probe")).toBe("ok");
    } finally {
      await store.close();
    }
  });

  it("audit.seq is a monotonic identity column", async () => {
    await pool.query("INSERT INTO audit (at, actor, action, target) VALUES ($1,$2,$3,$4)", [1, "a", "x", "t"]);
    await pool.query("INSERT INTO audit (at, actor, action, target) VALUES ($1,$2,$3,$4)", [2, "a", "y", "t"]);
    const { rows } = await pool.query("SELECT seq FROM audit ORDER BY seq");
    expect(rows.length).toBe(2);
    expect(Number(rows[1]!.seq)).toBeGreaterThan(Number(rows[0]!.seq));
  });

  it("stores and indexes workspace-qualified audit records", async () => {
    await pool.query("INSERT INTO audit (at, actor, action, target, workspace_id) VALUES ($1,$2,$3,$4,$5)", [3, "a", "project.create", "p", "ws-a"]);
    const { rows } = await pool.query("SELECT workspace_id FROM audit WHERE target = 'p'");
    expect(rows[0]?.workspace_id).toBe("ws-a");
  });

  // The crux of: concurrent claimers using FOR UPDATE SKIP LOCKED must each
  // get a DISJOINT set of runs — every run claimed exactly once, no blocking, no
  // duplicates. This is what replaces SQLite's single-writer serialization.
  it("FOR UPDATE SKIP LOCKED claims every queued run exactly once under concurrency", async () => {
    const N = 200;
    const values = Array.from({ length: N }, (_, i) => `('r${i}','p','queued',${i},'proj')`).join(",");
    await pool.query(`INSERT INTO runs (id, pipeline, status, started_at, project_id) VALUES ${values}`);

    const claimOne = async (db: Pool, workerId: string): Promise<string | null> => {
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const sel = await client.query(
          `SELECT id FROM runs WHERE status = 'queued' AND project_id IS NOT NULL
           ORDER BY started_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED`,
        );
        const row = sel.rows[0];
        if (row === undefined) {
          await client.query("COMMIT");
          return null;
        }
        await client.query("UPDATE runs SET status = 'running', worker_id = $1 WHERE id = $2", [workerId, row.id]);
        await client.query("COMMIT");
        return String(row.id);
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    };

    // Two independent pools (separate connections) claim concurrently until drained.
    const poolB = openPostgresPool(uri);
    const claimed: string[] = [];
    const drain = async (db: Pool, workerId: string): Promise<void> => {
      for (;;) {
        const id = await claimOne(db, workerId);
        if (id === null) break;
        claimed.push(id);
      }
    };
    try {
      await Promise.all([drain(pool, "A"), drain(poolB, "B")]);
    } finally {
      await poolB.end();
    }

    // Every run claimed exactly once — no duplicates, none dropped.
    expect(claimed.length).toBe(N);
    expect(new Set(claimed).size).toBe(N);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM runs WHERE status = 'queued'");
    expect(Number(rows[0]!.n)).toBe(0);
  });
});
