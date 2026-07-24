/**
 * Store selection. One entry point the daemons call to open the right
 * backend: PostgreSQL when a connection string is configured, else the local
 * SQLite store. Lives here (not in a leaf lib) because it's the one place that
 * legitimately depends on *both* backends.
 */
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { openPostgresStore } from "./pg-store.js";

export interface StoreSelection {
  /** PostgreSQL connection string. When non-empty, Postgres is used. */
  databaseUrl?: string | undefined;
  /** SQLite database file path (used when there is no `databaseUrl`). */
  sqlitePath: string;
  /** Max pooled Postgres connections (default 10). */
  poolMax?: number | undefined;
  /** Per-statement Postgres timeout in ms (default 30000). */
  statementTimeoutMs?: number | undefined;
}

const DEFAULT_POOL_MAX = 10;
const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;

/** True when the selection resolves to PostgreSQL (a non-empty `databaseUrl`). */
export function isPostgresSelected(sel: Pick<StoreSelection, "databaseUrl">): boolean {
  return typeof sel.databaseUrl === "string" && sel.databaseUrl.trim() !== "";
}

/**
 * Open the configured {@link RunStore}: PostgreSQL with pool tuning + statement
 * timeout when a `databaseUrl` is present, otherwise the SQLite store at
 * `sqlitePath`. Both satisfy the same async interface, so callers don't branch.
 */
export async function openStore(sel: StoreSelection): Promise<RunStore> {
  if (isPostgresSelected(sel)) {
    const timeout = sel.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
    return openPostgresStore({
      connectionString: sel.databaseUrl,
      max: sel.poolMax ?? DEFAULT_POOL_MAX,
      statement_timeout: timeout,
      query_timeout: timeout,
    });
  }
  return openRunStore(sel.sqlitePath);
}
