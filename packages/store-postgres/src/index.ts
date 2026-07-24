/**
 * `@flowwright/store-postgres` — a PostgreSQL backend for the asynchronous FlowWright
 * `RunStore` interface for multi-process team deployments.
 *
 * It exposes the connection pool, idempotent baseline schema initialization, and
 * the complete repository implementation with atomic `FOR UPDATE SKIP LOCKED`
 * claiming.
 */
import { Pool, type PoolConfig } from "pg";
import { PG_BASELINE_DDL } from "./schema.js";
import { ensureSchemaVersion } from "./pg-store.js";

export * from "./schema.js";
export { openPostgresStore, ensureSchemaVersion, PG_SCHEMA_VERSION } from "./pg-store.js";
export { openStore, isPostgresSelected, type StoreSelection } from "./select.js";
export { createPostgresEventNotifier, RUN_EVENTS_CHANNEL, type PostgresEventNotifier } from "./pg-notifier.js";

/** Open a `pg` connection pool from a connection string or explicit config. */
export function openPostgresPool(config: string | PoolConfig): Pool {
  return typeof config === "string" ? new Pool({ connectionString: config }) : new Pool(config);
}

/**
 * Open a pool and ensure the baseline schema exists idempotently. Callers that
 * need the full repository should use {@link openPostgresStore}.
 */
export async function initPostgresSchema(config: string | PoolConfig): Promise<Pool> {
  const pool = openPostgresPool(config);
  await pool.query(PG_BASELINE_DDL);
  await ensureSchemaVersion(pool);
  return pool;
}
