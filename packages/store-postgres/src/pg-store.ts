/**
 * PostgreSQL implementation of the (async) `RunStore`.
 *
 * Mirrors the SQLite store in `@flowwright/runtime` method-for-method, so the two
 * are behaviourally interchangeable (verified by the parity matrix). The notable
 * differences are dialect-level, not logical:
 * - `$n` placeholders instead of `?`;
 * - the claim uses `FOR UPDATE OF r SKIP LOCKED` for atomic, non-blocking,
 * no-duplicate claiming across processes (replacing SQLite's single writer);
 * - `ILIKE` for the case-insensitive run search (SQLite `LIKE` is case-insensitive);
 * - `GREATEST`/`FLOOR`/`NULLS LAST` where SQLite uses `MAX`/`CAST`/implicit nulls;
 * - `int8` columns are parsed back to `number` (see the type parser below).
 */
import { randomUUID } from "node:crypto";
import { Pool, types, type PoolClient, type PoolConfig } from "pg";
import {
  META_POOL_QUOTAS,
  META_SPECIALIZED,
  type ArtifactRow,
  type AuditRow,
  type AuthChallengeRow,
  type CredentialRow,
  type MfaMethodRow,
  type NotificationChannelRow,
  type NotificationDeliveryRow,
  type NotificationEventRow,
  type NotificationPreferenceRow,
  type NotificationRow,
  type NotificationSubscriptionRow,
  type SessionRow,
  type ProjectRow,
  type ProjectConfig,
  type ProjectConfigVersionRow,
  type ProjectRepositoryLinkRow,
  type ProviderDeliveryRow,
  type ProviderInstallationRow,
  type ProviderRepositoryRow,
  type RunRow,
  type RunStore,
  type SourceControlProviderConfigRow,
  type AnnouncementRow,
  type StageRow,
  type StoredRunEvent,
  type UserRow,
  type WorkerIdentityRow,
  type WorkerRow,
  type WorkspaceMemberRow,
  type UserExternalIdentityRow,
  type WorkspaceRow,
  slugifyName,
  uniqueSlug,
  PG_SQL,
  jsonOrNull,
  num,
  numOrNull,
  rowToAnnouncement as toAnnouncement,
  strArray,
  strOrNull,
  toArtifact,
  toAudit,
  toChallenge,
  toCommit,
  toCredential,
  toExternalIdentity,
  toMfaMethod,
  toNotification,
  toNotificationChannel,
  toNotificationDelivery,
  toNotificationEvent,
  toNotificationPreference,
  toNotificationSubscription,
  toProject,
  toProjectRepositoryLink,
  toProviderDelivery,
  toProviderInstallation,
  toProviderRepository,
  toRun,
  toSession,
  toSourceControlProviderConfig,
  toStage,
  toStoredEvent,
  toUser,
  toWorker,
  toWorkerIdentity,
  toWorkspace,
  toWorkspaceMember,
} from "@flowwright/runtime";
import { PG_BASELINE_DDL } from "./schema.js";
import { RUN_EVENTS_CHANNEL } from "./pg-notifier.js";

// Mirror the runtime store's claim tunables (not exported there). Keep in sync.
const CLAIM_SCAN_WINDOW = 200;
const WORKER_FRESH_MS = 15_000;

/**
 * Version of the PostgreSQL schema this build understands. The baseline
 * is v1; bump it (and add a forward migration) for every schema change. Stamped
 * in `meta.schema_version` on open, and checked: an older server refuses to boot
 * against a database a newer server already migrated — the rolling-upgrade safety
 * gate (a peer never silently corrupts a schema it doesn't understand).
 */
// v23 (announcements): new table. v24 (announcement title/priority/role targeting).
export const PG_SCHEMA_VERSION = 24;

interface SchemaCheckable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Stamp/verify the schema version; throw if the DB is newer than this build. */
export async function ensureSchemaVersion(db: SchemaCheckable): Promise<void> {
  const { rows } = await db.query("SELECT value FROM meta WHERE key = 'schema_version'");
  const current = rows[0] !== undefined ? Number(rows[0].value) : null;
  if (current !== null && current > PG_SCHEMA_VERSION) {
    throw new Error(
      `postgres store schema is v${current} but this build understands v${PG_SCHEMA_VERSION} — ` +
        `upgrade this server/worker before it runs against the migrated database (rolling-upgrade safety)`,
    );
  }
  if (current === null || current < PG_SCHEMA_VERSION) {
    // v20 (one-project-per-repo): collapse each repo's managed per-branch/PR links into a
    // single repo-level link, merging run history onto one survivor and archiving the
    // duplicates — all in one data-modifying CTE (connection-safe over a pool). No-op on a
    // fresh DB (no managed links). Then the unique index (repo-only) can be created.
    await db.query(ONE_PROJECT_PER_REPO_MERGE);
    await db.query("DROP INDEX IF EXISTS idx_repository_links_repo_branch");
    await db.query("DROP INDEX IF EXISTS idx_repository_links_repo");
    await db.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_repository_links_repo ON project_repository_links(workspace_id, installation_id, provider_repository_id)");
    // v21 (project slugs + per-project run numbers): backfill run numbers via a
    // window function, then slugs computed in JS for uniqueness within each
    // workspace, then seed each project's counter. No-op on a fresh DB.
    await db.query(`WITH numbered AS (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY started_at ASC, id ASC) AS n
        FROM runs WHERE project_id IS NOT NULL
      )
      UPDATE runs SET run_number = numbered.n FROM numbered
      WHERE runs.id = numbered.id AND runs.run_number IS NULL`);
    const taken = new Map<string, Set<string>>();
    const bucket = (ws: string): Set<string> => {
      let s = taken.get(ws);
      if (!s) taken.set(ws, (s = new Set<string>()));
      return s;
    };
    const { rows: assigned } = await db.query("SELECT workspace_id, slug FROM projects WHERE slug IS NOT NULL");
    for (const r of assigned) bucket(String(r.workspace_id ?? "")).add(String(r.slug));
    const { rows: pending } = await db.query("SELECT id, name, workspace_id FROM projects WHERE slug IS NULL ORDER BY created_at ASC, id ASC");
    for (const r of pending) {
      const set = bucket(String(r.workspace_id ?? ""));
      const slug = uniqueSlug(slugifyName(String(r.name)), set);
      set.add(slug);
      await db.query("UPDATE projects SET slug = $1 WHERE id = $2", [slug, String(r.id)]);
    }
    await db.query("UPDATE projects SET run_counter = COALESCE((SELECT MAX(run_number) FROM runs WHERE runs.project_id = projects.id), 0)");
    // v22 (repo-name-only project names): rename managed `owner/repo` projects to just
    // the repo name and re-slug (unique per workspace). Mirrors SQLite v45. No-op on fresh.
    const { rows: managed } = await db.query(
      `SELECT id, name, workspace_id FROM projects
       WHERE name LIKE '%/%' AND id IN (SELECT project_id FROM project_repository_links WHERE managed = 1)
       ORDER BY created_at ASC, id ASC`,
    );
    if (managed.length > 0) {
      const takenSlugs = new Map<string, Set<string>>();
      const { rows: slugRows } = await db.query("SELECT workspace_id, slug FROM projects WHERE slug IS NOT NULL");
      for (const r of slugRows) {
        const ws = String(r.workspace_id ?? "");
        if (!takenSlugs.has(ws)) takenSlugs.set(ws, new Set<string>());
        takenSlugs.get(ws)!.add(String(r.slug));
      }
      for (const r of managed) {
        const full = String(r.name);
        const repoName = full.slice(full.lastIndexOf("/") + 1);
        if (repoName === "") continue;
        const ws = String(r.workspace_id ?? "");
        if (!takenSlugs.has(ws)) takenSlugs.set(ws, new Set<string>());
        const set = takenSlugs.get(ws)!;
        const slug = uniqueSlug(slugifyName(repoName), set);
        set.add(slug);
        await db.query("UPDATE projects SET name = $1, slug = $2 WHERE id = $3", [repoName, slug, String(r.id)]);
      }
    }
    // Fresh DB (or a forward bump): stamp the current version.
    await db.query("INSERT INTO meta (key, value) VALUES ('schema_version', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [String(PG_SCHEMA_VERSION)]);
  }
}

/** One statement: pick a survivor link per (workspace, installation, repo), move runs off the
 * losers, archive + unlink them, and normalize the survivor to a repo-level link. */
const ONE_PROJECT_PER_REPO_MERGE = `
  WITH survivor AS (
    SELECT DISTINCT ON (workspace_id, installation_id, provider_repository_id)
      workspace_id, installation_id, provider_repository_id, project_id AS survivor_project, managed AS survivor_managed
    FROM project_repository_links
    WHERE (workspace_id, installation_id, provider_repository_id) IN (
      SELECT workspace_id, installation_id, provider_repository_id FROM project_repository_links WHERE managed = 1
    )
    ORDER BY workspace_id, installation_id, provider_repository_id, (branch IS NULL) DESC, managed ASC, created_at ASC
  ),
  merge AS (
    SELECT l.project_id AS loser, s.survivor_project AS survivor
    FROM project_repository_links l
    JOIN survivor s USING (workspace_id, installation_id, provider_repository_id)
    WHERE l.managed = 1 AND l.project_id <> s.survivor_project
  ),
  moved AS ( UPDATE runs SET project_id = m.survivor FROM merge m WHERE runs.project_id = m.loser ),
  archived AS ( UPDATE projects SET archived = 1 FROM merge m WHERE projects.id = m.loser ),
  unlinked AS ( DELETE FROM project_repository_links l USING merge m WHERE l.project_id = m.loser ),
  normalized AS (
    UPDATE project_repository_links l
      SET branch = NULL, last_scan_sha = NULL,
        triggers_json = '{"push":{"branches":["**"]},"pullRequest":{"actions":["opened","synchronize","reopened"]}}'
      FROM survivor s WHERE l.managed = 1 AND l.project_id = s.survivor_project
  )
  UPDATE projects SET name = regexp_replace(name, '[@#].*$', '')
    FROM survivor s WHERE projects.id = s.survivor_project AND s.survivor_managed = 1`;

// `pg` returns `int8` (bigint) columns as strings by default; the runtime row
// types use `number`, so parse them back. `int4`/`integer` already arrive as
// numbers. Set once at module load (process-wide, which is what we want).
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

// Row mappers shared with the SQLite store live in @flowwright/runtime
// (store-shared/rows); only the dialect-divergent ones remain here.

function toProjectConfigVersion(r: Record<string, unknown>): ProjectConfigVersionRow {
  return {
    seq: num(r.seq),
    projectId: String(r.project_id),
    workspaceId: strOrNull(r.workspace_id),
    at: num(r.at),
    actor: String(r.actor),
    config: (typeof r.config === "string" ? JSON.parse(r.config) : r.config) as ProjectConfig,
  };
}

/**
 * Open a PostgreSQL-backed {@link RunStore}, ensuring the baseline schema exists.
 * Behaviourally interchangeable with `openRunStore` (SQLite) from
 * `@flowwright/runtime`.
 */
export async function openPostgresStore(config: string | PoolConfig): Promise<RunStore> {
  const pool = typeof config === "string" ? new Pool({ connectionString: config }) : new Pool(config);
  try {
    await pool.query(PG_BASELINE_DDL);
    // rolling-upgrade safety: refuse to run against a schema a newer peer
    // already migrated past what this build understands.
    await ensureSchemaVersion(pool);
  } catch (e) {
    await pool.end().catch(() => {});
    throw e;
  }

  type Row = Record<string, unknown>;
  const rows = async (sql: string, params: unknown[] = []): Promise<Row[]> => (await pool.query(sql, params)).rows;
  const one = async (sql: string, params: unknown[] = []): Promise<Row | undefined> => (await pool.query(sql, params)).rows[0];
  const run = async (sql: string, params: unknown[] = []): Promise<number> => (await pool.query(sql, params)).rowCount ?? 0;

  /** Write-transaction seam (the PostgreSQL analogue of the SQLite `tx`): a
   * dedicated client running BEGIN…COMMIT, rollback-and-rethrow on error. The
   * claim uses `FOR UPDATE SKIP LOCKED` inside this transaction. */
  const tx = async <T>(body: (c: PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await body(client);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw e;
    } finally {
      client.release();
    }
  };

  return {
    async withAdvisoryLock(key, fn, opts) {
      // Session advisory lock on a pinned client, held for the critical section.
      // The key is hashed to a bigint (hashtext→int4→int8); collisions across the
      // few distinct keys are negligible. fn's own queries use the pool normally.
      const client = await pool.connect();
      try {
        if (opts?.wait === true) {
          await client.query("SELECT pg_advisory_lock(hashtext($1)::bigint)", [key]);
        } else {
          const r = await client.query("SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok", [key]);
          if (r.rows[0]?.ok !== true) return { ran: false };
        }
        try {
          return { ran: true, value: await fn() };
        } finally {
          await client.query("SELECT pg_advisory_unlock(hashtext($1)::bigint)", [key]);
        }
      } finally {
        client.release();
      }
    },
    async startRun(r) {
      await run(PG_SQL.startRun, [r.id, r.pipeline, r.startedAt, r.gitBranch ?? null, r.gitSha ?? null, r.projectId ?? null, r.projectId ?? null, r.triggeredBy ?? null]);
    },
    async enqueueRun(r) {
      const reqLabels = r.routing?.requiredLabels ?? [];
      const reqCaps = r.routing?.requiredCapabilities ?? [];
      const prefLabels = r.routing?.preferredLabels ?? [];
      const s = r.source;
      // Atomically claim the next per-project run number. UPDATE … RETURNING takes a
      // row lock, so concurrent enqueues on the same project get distinct numbers.
      const counted = await one(PG_SQL.claimRunNumber, [r.projectId]);
      const runNumber = counted ? num(counted.run_counter) : null;
      await run(PG_SQL.enqueueRun, [
        r.id,
        r.pipeline,
        r.queuedAt,
        r.projectId,
        runNumber,
        r.projectId,
        r.triggeredBy ?? null,
        reqLabels.length > 0 ? JSON.stringify(reqLabels) : null,
        reqCaps.length > 0 ? JSON.stringify(reqCaps) : null,
        r.priority ?? 0,
        prefLabels.length > 0 ? JSON.stringify(prefLabels) : null,
        r.kind ?? null,
        r.gitBranch ?? s?.headRef ?? null,
        s?.sha ?? null,
        s?.provider ?? null,
        s?.configId ?? s?.provider ?? null,
        s?.repositoryId ?? null,
        s?.eventType ?? null,
        s?.ref ?? null,
        s?.changeNumber ?? null,
        s?.deliveryId ?? null,
      ]);
    },
    async getRunByDeliveryId(deliveryId) {
      const row = await one(PG_SQL.getRunByDeliveryId, [deliveryId]);
      return row ? toRun(row) : null;
    },
    async setRunCheckReported(runId, checkRunId, state) {
      await run(PG_SQL.setRunCheckReported, [checkRunId, state, runId]);
    },
    async setRunStatusReported(runId, state) {
      await run(PG_SQL.setRunStatusReported, [state, runId]);
    },
    async listRunsNeedingStatusReport(opts) {
      return (await rows(PG_SQL.listRunsNeedingStatusReport, [opts.since, opts.limit ?? 100])).map(toRun);
    },
    async requeueRun(id) {
      await run(PG_SQL.requeueRun, [id]);
    },
    async pendingRuns() {
      return (await rows(PG_SQL.pendingRuns)).map((row) => ({
        id: String(row.id),
        projectId: String(row.project_id),
      }));
    },
    async claimNextRun({ workerId, labels, capabilities, leaseMs, now }) {
      return tx(async (c) => {
        const haveLabels = new Set(labels);
        const haveCaps = new Set(capabilities);
        const compatible = (r: RunRow): boolean => r.requiredLabels.every((l) => haveLabels.has(l)) && r.requiredCapabilities.every((cp) => haveCaps.has(cp));
        const affine = (r: RunRow): boolean => r.preferredLabels.length > 0 && r.preferredLabels.every((l) => haveLabels.has(l));

        // Committed running-run count per project (concurrency cap).
        const running = new Map<string, number>();
        for (const rec of (await c.query("SELECT project_id AS pid, COUNT(*) AS n FROM runs WHERE status = 'running' AND project_id IS NOT NULL GROUP BY project_id")).rows) {
          running.set(String(rec.pid), num(rec.n));
        }
        // Committed running-run count per workspace (workspace concurrency cap).
        const wsRunning = new Map<string, number>();
        for (const rec of (await c.query("SELECT workspace_id AS wid, COUNT(*) AS n FROM runs WHERE status = 'running' AND workspace_id IS NOT NULL GROUP BY workspace_id")).rows) {
          wsRunning.set(String(rec.wid), num(rec.n));
        }

        //  fleet-aware scheduling config (meta keys; absent → off).
        const readMeta = async (key: string): Promise<unknown> => {
          const r = (await c.query("SELECT value FROM meta WHERE key = $1", [key])).rows[0];
          if (r === undefined) return undefined;
          try {
            return JSON.parse(String(r.value));
          } catch {
            return undefined;
          }
        };
        const spec = (await readMeta(META_SPECIALIZED)) as { labels?: string[]; capabilities?: string[] } | undefined;
        const specLabels = new Set(spec?.labels ?? []);
        const specCaps = new Set(spec?.capabilities ?? []);
        const isSpecialist = (ls: string[], cs: string[]): boolean => ls.some((l) => specLabels.has(l)) || cs.some((cp) => specCaps.has(cp));
        const meSpecialist = (specLabels.size > 0 || specCaps.size > 0) && isSpecialist(labels, capabilities);
        const alts: Array<{ labels: Set<string>; caps: Set<string> }> = [];
        if (meSpecialist) {
          for (const w of (await c.query("SELECT * FROM workers WHERE id != $1", [workerId])).rows) {
            const wr = toWorker(w);
            const free = wr.concurrency - wr.active > 0;
            const live = !wr.draining && now - wr.lastSeen <= WORKER_FRESH_MS;
            if (free && live && !isSpecialist(wr.labels, wr.capabilities)) {
              alts.push({ labels: new Set([...wr.labels, ...wr.trustedLabels]), caps: new Set(wr.capabilities) });
            }
          }
        }
        const altCanRun = (r: RunRow): boolean => alts.some((a) => r.requiredLabels.every((l) => a.labels.has(l)) && r.requiredCapabilities.every((cp) => a.caps.has(cp)));

        // Pool quotas: cap concurrently-running runs that require a given label.
        const quotas = (await readMeta(META_POOL_QUOTAS)) as Record<string, number> | undefined;
        const poolRunning = new Map<string, number>();
        if (quotas !== undefined && Object.keys(quotas).length > 0) {
          for (const r of (await c.query("SELECT required_labels FROM runs WHERE status = 'running' AND required_labels IS NOT NULL")).rows) {
            for (const l of strArray(r.required_labels)) {
              if (quotas[l] !== undefined) poolRunning.set(l, (poolRunning.get(l) ?? 0) + 1);
            }
          }
        }
        const overPoolQuota = (r: RunRow): boolean => quotas !== undefined && r.requiredLabels.some((l) => quotas[l] !== undefined && (poolRunning.get(l) ?? 0) >= quotas[l]!);

        // Lock the candidate run rows (not the joined projects) so concurrent
        // claimers see disjoint candidates — atomic, non-blocking, no duplicates.
        const candidates = (
          await c.query(
            `SELECT r.*, p.max_concurrency AS proj_max_concurrency, w.max_concurrency AS ws_max_concurrency
             FROM runs r LEFT JOIN projects p ON r.project_id = p.id LEFT JOIN workspaces w ON r.workspace_id = w.id
             WHERE r.status = 'queued' AND r.project_id IS NOT NULL
             ORDER BY r.priority DESC NULLS LAST, r.started_at ASC
             LIMIT ${CLAIM_SCAN_WINDOW}
             FOR UPDATE OF r SKIP LOCKED`,
          )
        ).rows;

        let chosen: RunRow | null = null;
        for (const rec of candidates) {
          const r = toRun(rec);
          if (!compatible(r)) continue;
          const max = numOrNull(rec.proj_max_concurrency);
          if (max !== null && (running.get(r.projectId!) ?? 0) >= max) continue;
          const wsMax = numOrNull(rec.ws_max_concurrency);
          if (wsMax !== null && r.workspaceId !== null && (wsRunning.get(r.workspaceId) ?? 0) >= wsMax) continue;
          if (overPoolQuota(r)) continue;
          if (meSpecialist && !isSpecialist(r.requiredLabels, r.requiredCapabilities) && altCanRun(r)) continue;

          if (chosen === null) {
            chosen = r;
            if (affine(r)) break;
            continue;
          }
          if (r.priority !== chosen.priority) break;
          if (affine(r)) {
            chosen = r;
            break;
          }
        }

        if (chosen === null) return null;
        await c.query("UPDATE runs SET status = 'running', started_at = $1, worker_id = $2, leased_until = $3 WHERE id = $4", [now, workerId, now + leaseMs, chosen.id]);
        return { ...chosen, status: "running", startedAt: now };
      });
    },
    async heartbeatRun(id, workerId, leasedUntil) {
      await run(PG_SQL.heartbeatRun, [leasedUntil, id, workerId]);
    },
    async reapExpiredRuns(now) {
      return run(PG_SQL.reapExpiredRuns, [now]);
    },
    async countQueued() {
      return num((await one(PG_SQL.countQueued))!.n);
    },
    async listQueuedRunsWithRouting() {
      return (await rows(PG_SQL.listQueuedRunsWithRouting)).map(toRun);
    },
    async queuePosition(id) {
      const row = await one(PG_SQL.queuePosition, [id]);
      return num(row!.n);
    },
    async requestCancel(id, now) {
      return tx(async (c) => {
        const row = (await c.query(PG_SQL.getRunStatus, [id])).rows[0];
        if (row === undefined) return null;
        const status = String(row.status);
        if (status === "queued") {
          await c.query(PG_SQL.cancelQueuedRun, [now, id]);
          return { outcome: "cancelled", status: "cancelled" };
        }
        if (status === "running") {
          await c.query(PG_SQL.markCancelRequested, [id]);
          return { outcome: "cancelling", status: "running" };
        }
        return { outcome: "already-terminal", status };
      });
    },
    async isCancelRequested(id) {
      const row = await one(PG_SQL.getCancelRequested, [id]);
      return row !== undefined && num(row.cancel_requested ?? 0) === 1;
    },
    async appendRunEvent(e) {
      // Per-run append order is guaranteed by the single-worker-holds-lease
      // invariant (the PK (run_id, sequence) would reject an interleaving).
      // the same statement emits a `pg_notify` (delivered on commit) so
      // SSE streamers in *any* process wake — cross-process fanout.
      await run(
        `WITH ins AS (
           INSERT INTO run_events (run_id, sequence, type, emitted_at, worker_id, payload)
           VALUES ($1, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM run_events WHERE run_id = $2), $3, $4, $5, $6)
           RETURNING run_id
         )
         SELECT pg_notify('${RUN_EVENTS_CHANNEL}', run_id) FROM ins`,
        [e.runId, e.runId, e.type, e.emittedAt, e.workerId ?? null, JSON.stringify(e.payload ?? null)],
      );
    },
    async getRunEvents(runId, after = 0, limit = 2000) {
      return (await rows(PG_SQL.getRunEvents, [runId, after, limit])).map(toStoredEvent);
    },
    async lastEventSequence(runId) {
      return num((await one(PG_SQL.lastEventSequence, [runId]))!.n);
    },
    async saveRunPlan(runId, plan) {
      await run(PG_SQL.saveRunPlan, [runId, plan]);
    },
    async getRunPlan(runId) {
      const row = await one(PG_SQL.getRunPlan, [runId]);
      return row ? String(row.plan) : null;
    },
    async finishRun(id, p) {
      await run(PG_SQL.finishRun, [p.status, p.exitCode, p.finishedAt, p.durationMs, id]);
    },
    async addStage(s) {
      await run(PG_SQL.addStage, [s.runId, s.stageId, s.name, s.status, s.durationMs, s.attempts, s.orderIndex, s.startedAt, s.finishedAt]);
    },
    async listRuns(limit = 50) {
      return (await rows(PG_SQL.listRuns, [limit])).map(toRun);
    },
    async listRunsForWorkspaces(workspaceIds, limit = 50) {
      if (workspaceIds.length === 0) return [];
      return (await rows("SELECT * FROM runs WHERE workspace_id = ANY($1::text[]) ORDER BY started_at DESC LIMIT $2", [workspaceIds, limit])).map(toRun);
    },
    async listRunsByWorkspace(workspaceId, filters = {}, opts = {}) {
      const where = ["workspace_id = $1"];
      const args: (string | number)[] = [workspaceId];
      const add = (col: string, op: string, value: string | number): void => { args.push(value); where.push(`${col} ${op} $${args.length}`); };
      if (filters.projectId !== undefined) add("project_id", "=", filters.projectId);
      if (filters.status !== undefined) add("status", "=", filters.status);
      if (filters.branch !== undefined) add("git_branch", "=", filters.branch);
      if (filters.changeNumber !== undefined) add("sc_change_number", "=", filters.changeNumber);
      if (filters.trigger !== undefined) add("triggered_by", "=", filters.trigger);
      if (filters.from !== undefined) add("started_at", ">=", filters.from);
      if (filters.to !== undefined) add("started_at", "<=", filters.to);
      args.push(opts.limit ?? 50);
      const limitIdx = args.length;
      args.push(opts.offset ?? 0);
      const offsetIdx = args.length;
      return (await rows(`SELECT * FROM runs WHERE ${where.join(" AND ")} ORDER BY started_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`, args)).map(toRun);
    },
    async getRun(id) {
      const row = await one(PG_SQL.getRun, [id]);
      return row ? toRun(row) : null;
    },
    async getRunByProjectNumber(projectId, runNumber) {
      const row = await one(PG_SQL.getRunByProjectNumber, [projectId, runNumber]);
      return row ? toRun(row) : null;
    },
    async getStages(runId) {
      return (await rows(PG_SQL.getStages, [runId])).map(toStage);
    },
    async latestRunId() {
      const row = await one(PG_SQL.latestRunId);
      return row ? String(row.id) : null;
    },
    async addProject(p) {
      await run(
        PG_SQL.addProject,
        [p.id, p.workspaceId, p.slug, p.name, p.repo, p.branch ?? null, p.file, p.setup ?? null, p.schedule ?? null, p.archived ? 1 : 0, p.createdAt, p.requiredLabels.length > 0 ? JSON.stringify(p.requiredLabels) : null, p.requiredCapabilities.length > 0 ? JSON.stringify(p.requiredCapabilities) : null, p.priority, p.maxConcurrency, p.preferredLabels.length > 0 ? JSON.stringify(p.preferredLabels) : null],
      );
    },
    async updateProject(id, p) {
      return (
        (await run(
          PG_SQL.updateProject,
          [p.name, p.repo, p.branch, p.file, p.setup, p.schedule, p.requiredLabels.length > 0 ? JSON.stringify(p.requiredLabels) : null, p.requiredCapabilities.length > 0 ? JSON.stringify(p.requiredCapabilities) : null, p.priority, p.maxConcurrency, p.preferredLabels.length > 0 ? JSON.stringify(p.preferredLabels) : null, id],
        )) > 0
      );
    },
    async setProjectArchived(id, archived) {
      return (await run(PG_SQL.setProjectArchived, [archived ? 1 : 0, id])) > 0;
    },
    async deleteProject(id) {
      await run(PG_SQL.deleteProjectCredentials, [id]);
      return (await run(PG_SQL.deleteProject, [id])) > 0;
    },
    async listProjects() {
      return (await rows(PG_SQL.listProjects)).map(toProject);
    },
    async listWorkspaceProjects(workspaceId, opts = {}) {
      const where = ["workspace_id = $1"];
      const args: unknown[] = [workspaceId];
      if (opts.archived !== undefined) { args.push(opts.archived ? 1 : 0); where.push(`archived = $${args.length}`); }
      if (opts.query !== undefined && opts.query.trim() !== "") { args.push(`%${opts.query.trim()}%`); where.push(`(name ILIKE $${args.length} OR repo ILIKE $${args.length})`); }
      args.push(opts.limit ?? 50); const limitArg = args.length;
      args.push(opts.offset ?? 0); const offsetArg = args.length;
      return (await rows(`SELECT * FROM projects WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${limitArg} OFFSET $${offsetArg}`, args)).map(toProject);
    },
    async getProject(id) {
      const row = await one(PG_SQL.getProject, [id]);
      return row ? toProject(row) : null;
    },
    async getProjectBySlug(workspaceId, slug) {
      const row = await one(PG_SQL.getProjectBySlug, [workspaceId, slug]);
      return row ? toProject(row) : null;
    },
    async addProjectConfigVersion(v) {
      await run(PG_SQL.addProjectConfigVersion, [v.projectId, v.workspaceId, v.at, v.actor, JSON.stringify(v.config)]);
    },
    async listProjectConfigVersions(projectId, opts = {}) {
      const where = ["project_id = $1"];
      const args: unknown[] = [projectId];
      if (opts.before !== undefined) { args.push(opts.before); where.push(`seq < $${args.length}`); }
      args.push(opts.limit ?? 100);
      return (await rows(`SELECT * FROM project_config_versions WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT $${args.length}`, args)).map(toProjectConfigVersion);
    },
    async getProjectConfigVersion(seq) {
      const row = await one(PG_SQL.getProjectConfigVersion, [seq]);
      return row ? toProjectConfigVersion(row) : null;
    },
    async insertNotificationEvent(e) {
      const n = await run(PG_SQL.insertNotificationEvent, [e.id, e.workspaceId, e.projectId, e.eventType, e.category, e.severity, e.kind, e.sourceType, e.sourceId, e.actorId, e.occurredAt, e.dedupeKey, JSON.stringify(e.payload)]);
      return n > 0;
    },
    async listUnprocessedNotificationEvents(limit) {
      return (await rows(PG_SQL.listUnprocessedNotificationEvents, [limit])).map(toNotificationEvent);
    },
    async markNotificationEventProcessed(id, p) {
      if (p.error !== undefined) await run(PG_SQL.markNotificationEventFailed, [p.error, id]);
      else await run(PG_SQL.markNotificationEventProcessed, [p.at, id]);
    },
    async insertNotifications(ns) {
      for (const n of ns) {
        await run(
          `INSERT INTO notifications (id, event_id, user_id, workspace_id, project_id, title_key, body_key, render_data_json, severity, kind, action_type, action_target, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (event_id, user_id) DO NOTHING`,
          [n.id, n.eventId, n.userId, n.workspaceId, n.projectId, n.titleKey, n.bodyKey, JSON.stringify(n.renderData), n.severity, n.kind, n.actionType, n.actionTarget, n.createdAt, n.expiresAt],
        );
      }
    },
    async listNotifications(userId, opts = {}) {
      const where = ["user_id = $1"];
      const args: unknown[] = [userId];
      if (opts.cursor !== undefined) {
        args.push(opts.cursor.createdAt, opts.cursor.id);
        where.push(`(created_at < $${args.length - 1} OR (created_at = $${args.length - 1} AND id < $${args.length}))`);
      }
      if (opts.unreadOnly === true) where.push("read_at IS NULL");
      if (opts.category !== undefined) {
        args.push(opts.category);
        where.push(`event_id IN (SELECT id FROM notification_events WHERE category = $${args.length})`);
      }
      if (opts.workspaceId !== undefined) {
        args.push(opts.workspaceId);
        where.push(`workspace_id = $${args.length}`);
      }
      if (opts.includeArchived !== true) where.push("archived_at IS NULL");
      args.push(opts.limit ?? 50);
      return (await rows(`SELECT * FROM notifications WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${args.length}`, args)).map(toNotification);
    },
    async countUnreadNotifications(userId) {
      const row = await one(PG_SQL.countUnreadNotifications, [userId]);
      return num(row?.c ?? 0);
    },
    async getNotification(id) {
      const row = await one(PG_SQL.getNotification, [id]);
      return row ? toNotification(row) : null;
    },
    async updateNotification(userId, id, patch) {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.readAt !== undefined) { args.push(patch.readAt); sets.push(`read_at = $${args.length}`); }
      if (patch.resolvedAt !== undefined) { args.push(patch.resolvedAt); sets.push(`resolved_at = $${args.length}`); }
      if (patch.archivedAt !== undefined) { args.push(patch.archivedAt); sets.push(`archived_at = $${args.length}`); }
      if (sets.length === 0) return false;
      args.push(id, userId);
      return (await run(`UPDATE notifications SET ${sets.join(", ")} WHERE id = $${args.length - 1} AND user_id = $${args.length}`, args)) > 0;
    },
    async markNotificationsRead(userId, at, ids) {
      if (ids !== undefined) {
        if (ids.length === 0) return 0;
        return run("UPDATE notifications SET read_at = $1 WHERE user_id = $2 AND read_at IS NULL AND id = ANY($3)", [at, userId, ids]);
      }
      return run(PG_SQL.markNotificationsReadAll, [at, userId]);
    },
    async listNotificationPreferences(userId, workspaceId) {
      if (workspaceId !== undefined) {
        return (await rows(PG_SQL.listNotificationPreferencesByUserWorkspace, [userId, workspaceId])).map(toNotificationPreference);
      }
      return (await rows(PG_SQL.listNotificationPreferencesByUser, [userId])).map(toNotificationPreference);
    },
    async replaceNotificationPreferences(userId, workspaceId, prefs) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        if (workspaceId !== undefined) await c.query(PG_SQL.deleteNotificationPreferencesByUserWorkspace, [userId, workspaceId]);
        else await c.query(PG_SQL.deleteUserNotificationPreferences, [userId]);
        for (const p of prefs) {
          await c.query(PG_SQL.insertNotificationPreference, [p.userId, p.workspaceId, p.category, p.eventType, p.inAppMode, p.emailMode, p.updatedAt]);
        }
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    },
    async insertNotificationSubscription(s) {
      const n = await run(PG_SQL.insertNotificationSubscription, [s.id, s.userId, s.workspaceId, s.resourceType, s.resourceId, JSON.stringify(s.eventFilter), s.createdAt]);
      return n > 0;
    },
    async listNotificationSubscriptions(opts) {
      const where: string[] = [];
      const args: unknown[] = [];
      if (opts.userId !== undefined) { args.push(opts.userId); where.push(`user_id = $${args.length}`); }
      if (opts.resourceType !== undefined) { args.push(opts.resourceType); where.push(`resource_type = $${args.length}`); }
      if (opts.resourceId !== undefined) { args.push(opts.resourceId); where.push(`resource_id = $${args.length}`); }
      const sql = `SELECT * FROM notification_subscriptions${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC`;
      return (await rows(sql, args)).map(toNotificationSubscription);
    },
    async deleteNotificationSubscription(userId, id) {
      return (await run(PG_SQL.deleteNotificationSubscription, [id, userId])) > 0;
    },
    async pruneNotifications(now, retentionMs) {
      await run(PG_SQL.pruneNotificationsExpired, [now, now - retentionMs]);
      await run(PG_SQL.pruneNotificationEvents, [now - retentionMs]);
      await run(PG_SQL.pruneNotificationDeliveries, [now - retentionMs]);
    },
    async insertNotificationDeliveries(ds) {
      let inserted = 0;
      for (const d of ds) {
        inserted += await run(PG_SQL.insertNotificationDelivery, [d.id, d.notificationId, d.channel, d.destinationRef, d.state, d.idempotencyKey, d.scheduledAt]);
      }
      return inserted;
    },
    async claimDueNotificationDeliveries(claimedBy, now, leaseMs, limit) {
      return (
        await rows(
          `UPDATE notification_deliveries
           SET state = 'claimed', claimed_at = $1, claimed_by = $2, lease_expires_at = $3
           WHERE id IN (
             SELECT id FROM notification_deliveries
             WHERE (state IN ('pending', 'retry_wait') AND scheduled_at <= $4)
                OR (state = 'claimed' AND lease_expires_at < $4)
             ORDER BY scheduled_at ASC LIMIT $5
             FOR UPDATE SKIP LOCKED
           )
           RETURNING *`,
          [now, claimedBy, now + leaseMs, now, limit],
        )
      ).map(toNotificationDelivery);
    },
    async completeNotificationDelivery(id, p) {
      await run(PG_SQL.completeNotificationDelivery, [p.at, p.at, p.providerMessageId ?? null, id]);
    },
    async failNotificationDelivery(id, p) {
      if (p.retryAt !== undefined) await run(PG_SQL.failNotificationDeliveryRetry, [p.retryAt, p.at, p.errorCode, p.error, id]);
      else await run(PG_SQL.failNotificationDeliveryPermanent, [p.at, p.errorCode, p.error, id]);
    },
    async countNotificationDeliveriesByState() {
      const out: Record<string, number> = {};
      for (const r of await rows(PG_SQL.countNotificationDeliveriesByState)) out[String(r.state)] = num(r.c);
      return out;
    },
    async addWorkspace(w) {
      await run(PG_SQL.addWorkspace, [w.id, w.slug, w.name, w.createdAt]);
    },
    async updateWorkspace(id, p) {
      return (
        (await run(PG_SQL.updateWorkspace, [
          p.name,
          p.maxConcurrency,
          p.retentionDays,
          p.allowedLabels !== null && p.allowedLabels.length > 0 ? JSON.stringify(p.allowedLabels) : null,
          p.artifactQuotaBytes,
          id,
        ])) > 0
      );
    },
    async setWorkspaceArchived(id, archived) {
      return (await run(PG_SQL.setWorkspaceArchived, [archived ? 1 : 0, id])) > 0;
    },
    async listWorkspaces() {
      return (await rows(PG_SQL.listWorkspaces)).map(toWorkspace);
    },
    async getWorkspace(id) {
      const row = await one(PG_SQL.getWorkspace, [id]);
      return row ? toWorkspace(row) : null;
    },
    async getWorkspaceBySlug(slug) {
      const row = await one(PG_SQL.getWorkspaceBySlug, [slug]);
      return row ? toWorkspace(row) : null;
    },
    async listWorkspacesForUser(userId) {
      return (await rows(PG_SQL.listWorkspacesForUser, [userId])).map(toWorkspace);
    },
    async setWorkspaceMember(m) {
      await run(PG_SQL.setWorkspaceMember, [m.workspaceId, m.userId, m.role, m.createdAt, m.managed ? 1 : 0]);
    },
    async removeWorkspaceMember(workspaceId, userId) {
      return (await run(PG_SQL.removeWorkspaceMember, [workspaceId, userId])) > 0;
    },
    async listWorkspaceMembers(workspaceId) {
      return (await rows(PG_SQL.listWorkspaceMembers, [workspaceId])).map(toWorkspaceMember);
    },
    async getWorkspaceMember(workspaceId, userId) {
      const row = await one(PG_SQL.getWorkspaceMember, [workspaceId, userId]);
      return row ? toWorkspaceMember(row) : null;
    },
    async upsertExternalIdentity(i) {
      await run(PG_SQL.clearExternalIdentityForUser, [i.configId, i.userId]);
      await run(PG_SQL.upsertExternalIdentity, [i.configId, i.provider, i.providerUserId, i.userId, i.login, i.verifiedAt]);
    },
    async findUserByExternalIdentity(configId, providerUserId) {
      const row = await one(PG_SQL.findUserByExternalIdentity, [configId, providerUserId]);
      return row ? toExternalIdentity(row) : null;
    },
    async listExternalIdentitiesForUser(userId) {
      return (await rows(PG_SQL.listExternalIdentitiesForUser, [userId])).map(toExternalIdentity);
    },
    async deleteExternalIdentity(userId, configId) {
      return (await run(PG_SQL.deleteExternalIdentity, [userId, configId])) > 0;
    },
    async workspaceUsage(workspaceId) {
      const runsByStatus: Record<string, number> = {};
      for (const r of await rows(PG_SQL.workspaceRunsByStatus, [workspaceId])) {
        runsByStatus[String(r.status)] = num(r.n);
      }
      const b = await one(PG_SQL.workspaceArtifactBytes, [workspaceId]);
      return { runsByStatus, artifactBytes: num(b?.b ?? 0) };
    },
    async workspaceSummaries(workspaceIds, failedSinceMs) {
      const out = new Map<string, { projectCount: number; lastActivityAt: number | null; activeCount: number; failedCount: number }>();
      if (workspaceIds.length === 0) return out;
      for (const id of workspaceIds) out.set(id, { projectCount: 0, lastActivityAt: null, activeCount: 0, failedCount: 0 });
      const marks = workspaceIds.map((_, i) => `$${i + 1}`).join(", ");
      for (const r of await rows(`SELECT workspace_id, COUNT(*)::bigint AS n FROM projects WHERE workspace_id IN (${marks}) AND archived = 0 GROUP BY workspace_id`, workspaceIds)) {
        const e = out.get(String(r.workspace_id));
        if (e) e.projectCount = num(r.n);
      }
      const marks2 = workspaceIds.map((_, i) => `$${i + 2}`).join(", ");
      for (const r of await rows(`SELECT workspace_id, MAX(started_at) AS last, SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END)::bigint AS active, SUM(CASE WHEN status = 'failed' AND started_at >= $1 THEN 1 ELSE 0 END)::bigint AS failed FROM runs WHERE workspace_id IN (${marks2}) GROUP BY workspace_id`, [failedSinceMs, ...workspaceIds])) {
        const e = out.get(String(r.workspace_id));
        if (e) { e.lastActivityAt = r.last == null ? null : num(r.last); e.activeCount = num(r.active); e.failedCount = num(r.failed); }
      }
      return out;
    },
    async listProjectRuns(projectId, limit = 50) {
      return (await rows(PG_SQL.listProjectRuns, [projectId, limit])).map(toRun);
    },
    async listProjectRefs(projectId) {
      const refExpr = "CASE WHEN sc_change_number IS NOT NULL THEN (CASE WHEN sc_provider = 'gitlab' THEN 'mr/' ELSE 'pr/' END || sc_change_number) ELSE git_branch END";
      const result = await rows(
        `WITH r AS (SELECT *, ${refExpr} AS ref FROM runs WHERE project_id = $1)
         SELECT g.ref AS ref, g.total AS total, g.max_started AS last_started_at,
                latest.id AS last_run_id, latest.status AS last_status, latest.finished_at AS last_finished_at,
                latest.sc_change_number AS change_number, latest.git_branch AS branch
         FROM (SELECT ref, COUNT(*) AS total, MAX(started_at) AS max_started FROM r WHERE ref IS NOT NULL GROUP BY ref) g
         JOIN LATERAL (SELECT * FROM r WHERE r.ref = g.ref ORDER BY started_at DESC LIMIT 1) latest ON true
         ORDER BY g.max_started DESC`,
        [projectId],
      );
      return result.map((r) => {
        const changeNumber = r.change_number === null || r.change_number === undefined ? null : Number(r.change_number);
        return {
          ref: String(r.ref),
          kind: changeNumber !== null ? ("pull_request" as const) : ("branch" as const),
          branch: changeNumber !== null ? null : (r.branch === null || r.branch === undefined ? null : String(r.branch)),
          changeNumber,
          total: Number(r.total),
          lastRunId: String(r.last_run_id),
          lastStatus: String(r.last_status),
          lastFinishedAt: r.last_finished_at === null || r.last_finished_at === undefined ? null : Number(r.last_finished_at),
          lastStartedAt: Number(r.last_started_at),
        };
      });
    },
    async listRunsByWorker(workerId, limit = 50) {
      return (await rows(PG_SQL.listRunsByWorker, [workerId, limit])).map(toRun);
    },
    async searchRuns(q, limit = 20) {
      // ILIKE for case-insensitive matching (SQLite LIKE is case-insensitive).
      const like = "%" + q.replace(/[\\%_]/g, (ch) => "\\" + ch) + "%";
      return (await rows("SELECT * FROM runs WHERE id ILIKE $1 OR pipeline ILIKE $2 OR git_branch ILIKE $3 ORDER BY started_at DESC LIMIT $4", [like, like, like, limit])).map(toRun);
    },
    async searchRunsForWorkspaces(q, workspaceIds, limit = 20) {
      if (workspaceIds.length === 0) return [];
      const like = "%" + q.replace(/[\\%_]/g, (ch) => "\\" + ch) + "%";
      return (await rows("SELECT * FROM runs WHERE workspace_id = ANY($1::text[]) AND (id ILIKE $2 OR pipeline ILIKE $2 OR git_branch ILIKE $2) ORDER BY started_at DESC LIMIT $3", [workspaceIds, like, limit])).map(toRun);
    },
    async summarizeRuns(sinceMs) {
      const agg = (await one(PG_SQL.summarizeRunsAgg, [sinceMs]))!;
      // p95: GREATEST/FLOOR replace SQLite's MAX/CAST(... AS INTEGER) truncation.
      const p95 = await one(
        `SELECT duration_ms AS d FROM runs
         WHERE started_at >= $1 AND status IN ('success', 'failed') AND duration_ms IS NOT NULL
         ORDER BY duration_ms
         LIMIT 1 OFFSET (
           SELECT GREATEST(0, FLOOR(0.95 * (COUNT(*) - 1))::int)
           FROM runs WHERE started_at >= $2 AND status IN ('success', 'failed') AND duration_ms IS NOT NULL
         )`,
        [sinceMs, sinceMs],
      );
      return {
        total: num(agg.total ?? 0),
        success: num(agg.success ?? 0),
        failed: num(agg.failed ?? 0),
        avgDurationMs: agg.avg_dur == null ? null : Math.round(num(agg.avg_dur)),
        p95DurationMs: p95?.d == null ? null : num(p95.d),
      };
    },
    async summarizeRunsForWorkspaces(sinceMs, workspaceIds) {
      if (workspaceIds.length === 0) return { total: 0, success: 0, failed: 0, avgDurationMs: null, p95DurationMs: null };
      const agg = (await one(`SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, AVG(CASE WHEN status IN ('success', 'failed') AND duration_ms IS NOT NULL THEN duration_ms END) AS avg_dur FROM runs WHERE started_at >= $1 AND workspace_id = ANY($2::text[])`, [sinceMs, workspaceIds]))!;
      const p95 = await one(`SELECT duration_ms AS d FROM runs WHERE started_at >= $1 AND workspace_id = ANY($2::text[]) AND status IN ('success', 'failed') AND duration_ms IS NOT NULL ORDER BY duration_ms LIMIT 1 OFFSET (SELECT GREATEST(0, FLOOR(0.95 * (COUNT(*) - 1))::int) FROM runs WHERE started_at >= $1 AND workspace_id = ANY($2::text[]) AND status IN ('success', 'failed') AND duration_ms IS NOT NULL)`, [sinceMs, workspaceIds]);
      return { total: num(agg.total ?? 0), success: num(agg.success ?? 0), failed: num(agg.failed ?? 0), avgDurationMs: agg.avg_dur == null ? null : Math.round(num(agg.avg_dur)), p95DurationMs: p95?.d == null ? null : num(p95.d) };
    },
    async summarizeRunsDaily(sinceMs) {
      return (await rows(PG_SQL.summarizeRunsDaily, [sinceMs])).map((r) => ({ dayStartMs: num(r.day) * 86_400_000, total: num(r.total), success: num(r.success ?? 0), failed: num(r.failed ?? 0) }));
    },
    async summarizeRunsDailyForWorkspaces(sinceMs, workspaceIds) {
      if (workspaceIds.length === 0) return [];
      return (await rows("SELECT (started_at / 86400000) AS day, COUNT(*) AS total, SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM runs WHERE started_at >= $1 AND workspace_id = ANY($2::text[]) GROUP BY day ORDER BY day", [sinceMs, workspaceIds])).map((r) => ({ dayStartMs: num(r.day) * 86_400_000, total: num(r.total), success: num(r.success ?? 0), failed: num(r.failed ?? 0) }));
    },
    async gcInventory() {
      return (await rows(PG_SQL.gcInventory)).map((row) => ({
        id: String(row.id),
        projectId: row.project_id === null ? null : String(row.project_id),
        workspaceId: row.workspace_id === null || row.workspace_id === undefined ? null : String(row.workspace_id),
        status: String(row.status),
        startedAt: num(row.started_at),
        finishedAt: row.finished_at === null ? null : num(row.finished_at),
        artifactBytes: num(row.bytes),
      }));
    },
    async pruneRun(id) {
      await tx(async (c) => {
        for (const sql of [
          "DELETE FROM artifacts WHERE run_id = $1",
          "DELETE FROM run_events WHERE run_id = $1",
          "DELETE FROM run_plans WHERE run_id = $1",
          "DELETE FROM stages WHERE run_id = $1",
          "DELETE FROM runs WHERE id = $1",
        ]) {
          await c.query(sql, [id]);
        }
      });
    },
    async addUser(u) {
      await run(PG_SQL.addUser, [u.id, u.name, u.tokenHash, u.passwordHash ?? null, u.forcePasswordChange === true ? 1 : 0, u.role, u.createdAt, u.kind ?? "human", u.email ?? null, u.locale ?? null, u.workspaceScope ?? null]);
    },
    async getUserByEmail(email) {
      const row = await one(PG_SQL.getUserByEmail, [email]);
      return row ? toUser(row) : null;
    },
    async setUserName(id, name) {
      return (await run(PG_SQL.setUserName, [name, id])) > 0;
    },
    async setUserEmail(id, email) {
      return (await run(PG_SQL.setUserEmail, [email, id])) > 0;
    },
    async setUserEmailVerifiedAt(id, at) {
      return (await run(PG_SQL.setUserEmailVerifiedAt, [at, id])) > 0;
    },
    async setUserDigestSettings(id, timezone, digestHour) {
      return (await run(PG_SQL.setUserDigestSettings, [timezone, digestHour, id])) > 0;
    },
    async insertNotificationDigestItems(items) {
      for (const i of items) {
        await run(PG_SQL.insertNotificationDigestItem, [i.digestKey, i.notificationId, i.addedAt]);
      }
    },
    async listDueDigestKeys(now, limit) {
      // The window-close epoch is parsed from the key suffix.
      return (
        await rows(
          `SELECT DISTINCT digest_key FROM notification_digest_items d
           WHERE split_part(digest_key, ':', 2)::bigint <= $1
             AND NOT EXISTS (SELECT 1 FROM notification_deliveries nd WHERE nd.idempotency_key = d.digest_key)
           LIMIT $2`,
          [now, limit],
        )
      ).map((r) => String(r.digest_key));
    },
    async listNotificationDigestItems(digestKey) {
      return (await rows(PG_SQL.listNotificationDigestItems, [digestKey])).map((r) => ({
        notificationId: String(r.notification_id),
        addedAt: num(r.added_at),
      }));
    },
    async deleteNotificationDigestItems(digestKey) {
      return run(PG_SQL.deleteNotificationDigestItems, [digestKey]);
    },
    async countPendingDigestGroups(now) {
      const row = await one(
        `SELECT COUNT(DISTINCT digest_key) AS c FROM notification_digest_items d
         WHERE split_part(digest_key, ':', 2)::bigint <= $1
           AND NOT EXISTS (SELECT 1 FROM notification_deliveries nd WHERE nd.idempotency_key = d.digest_key)`,
        [now],
      );
      return num(row?.c ?? 0);
    },
    async countUnprocessedNotificationEvents() {
      const row = await one(PG_SQL.countUnprocessedNotificationEvents);
      return { count: num(row?.c ?? 0), oldestOccurredAt: row?.oldest == null ? null : num(row.oldest) };
    },
    async listNotificationDeliveriesAdmin(filter) {
      const where: string[] = [];
      const args: unknown[] = [];
      if (filter.state !== undefined) { args.push(filter.state); where.push(`state = $${args.length}`); }
      args.push(filter.limit);
      return (await rows(`SELECT * FROM notification_deliveries${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY scheduled_at DESC LIMIT $${args.length}`, args)).map(toNotificationDelivery);
    },
    async resetNotificationDelivery(id, at) {
      return (await run(PG_SQL.resetNotificationDelivery, [at, id])) > 0;
    },
    async getNotificationEvent(id) {
      const row = await one(PG_SQL.getNotificationEvent, [id]);
      return row ? toNotificationEvent(row) : null;
    },
    async listNotificationChannels(workspaceId) {
      return (await rows(PG_SQL.listNotificationChannels, [workspaceId])).map(toNotificationChannel);
    },
    async listEnabledNotificationChannels() {
      return (await rows(PG_SQL.listEnabledNotificationChannels)).map(toNotificationChannel);
    },
    async getNotificationChannel(id) {
      const row = await one(PG_SQL.getNotificationChannel, [id]);
      return row ? toNotificationChannel(row) : null;
    },
    async insertNotificationChannel(c) {
      await run(PG_SQL.insertNotificationChannel, [c.id, c.workspaceId, c.name, c.format, c.urlEnc, JSON.stringify(c.events), c.enabled ? 1 : 0, c.createdAt]);
    },
    async updateNotificationChannel(id, patch) {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.name !== undefined) { args.push(patch.name); sets.push(`name = $${args.length}`); }
      if (patch.format !== undefined) { args.push(patch.format); sets.push(`format = $${args.length}`); }
      if (patch.urlEnc !== undefined) { args.push(patch.urlEnc); sets.push(`url_enc = $${args.length}`); }
      if (patch.events !== undefined) { args.push(JSON.stringify(patch.events)); sets.push(`events_json = $${args.length}`); }
      if (patch.enabled !== undefined) { args.push(patch.enabled ? 1 : 0); sets.push(`enabled = $${args.length}`); }
      if (sets.length === 0) return false;
      args.push(id);
      return (await run(`UPDATE notification_channels SET ${sets.join(", ")} WHERE id = $${args.length}`, args)) > 0;
    },
    async deleteNotificationChannel(id) {
      return (await run(PG_SQL.deleteNotificationChannel, [id])) > 0;
    },
    async recordNotificationChannelOutcome(id, o) {
      if (o.error === null) await run(PG_SQL.recordNotificationChannelOk, [o.at, id]);
      else await run(PG_SQL.recordNotificationChannelErr, [o.error.slice(0, 300), id]);
    },
    async setUserLocale(id, locale) {
      return (await run(PG_SQL.setUserLocale, [locale, id])) > 0;
    },
    async getUserByTokenHash(tokenHash) {
      const row = await one(PG_SQL.getUserByTokenHash, [tokenHash]);
      return row ? toUser(row) : null;
    },
    async getUserByName(name) {
      const row = await one(PG_SQL.getUserByName, [name]);
      return row ? toUser(row) : null;
    },
    async getUserBySessionTokenHash(tokenHash, now) {
      const row = await one(PG_SQL.getUserBySessionTokenHash, [tokenHash, now]);
      return row ? toUser(row) : null;
    },
    async getUser(id) {
      const row = await one(PG_SQL.getUser, [id]);
      return row ? toUser(row) : null;
    },
    async listUsers() {
      return (await rows(PG_SQL.listUsers)).map(toUser);
    },
    async setUserRole(id, role) {
      return (await run(PG_SQL.setUserRole, [role, id])) > 0;
    },
    async setUserTokenHash(id, tokenHash) {
      return (await run(PG_SQL.setUserTokenHash, [tokenHash, id])) > 0;
    },
    async setUserPassword(id, passwordHash, forcePasswordChange) {
      return (await run(PG_SQL.setUserPassword, [passwordHash, forcePasswordChange ? 1 : 0, id])) > 0;
    },
    async addSession(s) {
      await run(PG_SQL.addSession, [s.id, s.userId, s.tokenHash, s.createdAt, s.expiresAt, s.authMethod ?? "password", s.authenticatedAt ?? s.createdAt, s.mfaVerifiedAt ?? null, s.mfaEnrollmentRequired ? 1 : 0]);
    },
    async deleteSession(id) {
      return (await run(PG_SQL.deleteSession, [id])) > 0;
    },
    async deleteSessionByTokenHash(tokenHash) {
      return (await run(PG_SQL.deleteSessionByTokenHash, [tokenHash])) > 0;
    },
    async deleteUserSessions(userId) {
      return run(PG_SQL.deleteUserSessions, [userId]);
    },
    async deleteExpiredSessions(now) {
      return run(PG_SQL.deleteExpiredSessions, [now]);
    },
    async deleteUser(id) {
      // Sessions/MFA cascade via FKs; notification tables have no user FK, so
      // purge personal notification data explicitly for privacy.
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(PG_SQL.deleteUserNotificationDeliveries, [id]);
        await c.query(PG_SQL.deleteUserNotificationDeliveriesByKey, [id]);
        await c.query(PG_SQL.deleteUserDigestItems, [id]);
        await c.query(PG_SQL.deleteUserNotifications, [id]);
        await c.query(PG_SQL.deleteUserNotificationPreferences, [id]);
        await c.query(PG_SQL.deleteUserNotificationSubscriptions, [id]);
        const res = await c.query(PG_SQL.deleteUserRow, [id]);
        await c.query("COMMIT");
        return (res.rowCount ?? 0) > 0;
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    },
    async countUsers() {
      return num((await one(PG_SQL.countUsers))!.n);
    },
    // --- MFA ---
    async getMfaMethod(userId) {
      const row = await one(PG_SQL.getMfaMethod, [userId]);
      return row ? toMfaMethod(row) : null;
    },
    async createMfaMethod(m) {
      await run(PG_SQL.createMfaMethod, [m.id, m.userId, m.kind, m.state, m.secretEnc, m.createdAt, m.verifiedAt, m.pendingExpiresAt, m.lastUsedCounter]);
    },
    async activateMfaMethod(id, verifiedAt) {
      return (await run(PG_SQL.activateMfaMethod, [verifiedAt, id])) > 0;
    },
    async advanceTotpCounter(id, counter) {
      return (await run(PG_SQL.advanceTotpCounter, [counter, id, counter])) > 0;
    },
    async deleteMfaMethods(userId) {
      return run(PG_SQL.deleteMfaMethods, [userId]);
    },
    async deleteExpiredPendingMethods(now) {
      return run(PG_SQL.deleteExpiredPendingMethods, [now]);
    },
    async listActiveMfaSecrets() {
      return (await rows(PG_SQL.listActiveMfaSecrets)).map((r) => ({ id: String(r.id), secretEnc: String(r.secret_enc) }));
    },
    async setMfaSecret(id, secretEnc) {
      return (await run(PG_SQL.setMfaSecret, [secretEnc, id])) > 0;
    },
    async addRecoveryCodes(userId, codeHashes, createdAt) {
      await tx(async (c) => {
        for (const hash of codeHashes) {
          await c.query(PG_SQL.insertRecoveryCode, [`rc-${randomUUID()}`, userId, hash, createdAt]);
        }
      });
    },
    async deleteRecoveryCodes(userId) {
      return run(PG_SQL.deleteRecoveryCodes, [userId]);
    },
    async consumeRecoveryCode(userId, codeHash, usedAt) {
      return (await run(PG_SQL.consumeRecoveryCode, [usedAt, userId, codeHash])) > 0;
    },
    async countUnusedRecoveryCodes(userId) {
      return num((await one(PG_SQL.countUnusedRecoveryCodes, [userId]))!.n);
    },
    async createLoginChallenge(c) {
      await tx(async (client) => {
        await client.query(PG_SQL.deleteUserChallengesOfKind, [c.userId, c.kind]);
        await client.query(PG_SQL.insertChallenge, [c.id, c.userId, c.tokenHash, c.kind, c.createdAt, c.expiresAt, c.failedAttempts]);
      });
    },
    async getLoginChallenge(tokenHash, now) {
      const row = await one(PG_SQL.getLoginChallenge, [tokenHash, now]);
      return row ? toChallenge(row) : null;
    },
    async getUserChallenge(userId, kind, now) {
      const row = await one(PG_SQL.getUserChallenge, [userId, kind, now]);
      return row ? toChallenge(row) : null;
    },
    async bumpChallengeAttempts(id) {
      const row = await one(PG_SQL.bumpChallengeAttempts, [id]);
      return row ? num(row.failed_attempts) : -1;
    },
    async deleteChallenge(id) {
      return (await run(PG_SQL.deleteChallenge, [id])) > 0;
    },
    async deleteUserChallenges(userId) {
      return run(PG_SQL.deleteUserChallenges, [userId]);
    },
    async deleteExpiredChallenges(now) {
      return run(PG_SQL.deleteExpiredChallenges, [now]);
    },
    async getSessionByTokenHash(tokenHash, now) {
      const row = await one(PG_SQL.getSessionByTokenHash, [tokenHash, now]);
      return row ? toSession(row) : null;
    },
    async refreshSessionAssurance(id, authMethod, mfaVerifiedAt, newTokenHash) {
      return (await run(PG_SQL.refreshSessionAssurance, [authMethod, mfaVerifiedAt, newTokenHash, id])) > 0;
    },
    async clearSessionEnrollmentRequired(id) {
      return (await run(PG_SQL.clearSessionEnrollmentRequired, [id])) > 0;
    },
    async createCredential(c) {
      await run(PG_SQL.createCredential, [c.id, c.name, c.type, c.scopeKind, c.scopeRef ?? null, c.provider ?? "builtin", c.valueEnc ?? null, c.providerRef ?? null, c.allowedWorkerLabels != null ? JSON.stringify(c.allowedWorkerLabels) : null, c.createdAt, c.createdAt]);
    },
    async updateCredentialValue(id, valueEnc, at) {
      return (await run(PG_SQL.updateCredentialValue, [valueEnc, at, at, id])) > 0;
    },
    async listCredentials(scope) {
      const list = scope
        ? await rows(PG_SQL.listCredentialsScoped, [scope.scopeKind, scope.scopeRef ?? null])
        : await rows(PG_SQL.listCredentialsAll);
      return list.map(toCredential);
    },
    async getCredential(id) {
      const row = await one(PG_SQL.getCredential, [id]);
      return row ? toCredential(row) : null;
    },
    async getCredentialByName(scopeKind, scopeRef, name) {
      const row = await one(PG_SQL.getCredentialByName, [scopeKind, scopeRef, name]);
      return row ? toCredential(row) : null;
    },
    async setCredentialWorkerLabels(id, labels, at) {
      return (await run(PG_SQL.setCredentialWorkerLabels, [labels != null && labels.length > 0 ? JSON.stringify(labels) : null, at, id])) > 0;
    },
    async reencryptCredentialValue(id, valueEnc) {
      await run(PG_SQL.reencryptCredentialValue, [valueEnc, id]);
    },
    async deleteCredential(id) {
      return (await run(PG_SQL.deleteCredential, [id])) > 0;
    },
    async touchCredentialUse(id, at) {
      await run(PG_SQL.touchCredentialUse, [at, id]);
    },
    // ── Source-control provider integrations ──
    async createProviderInstallation(i) {
      await run(PG_SQL.createProviderInstallation, [i.id, i.workspaceId, i.provider, i.configId ?? i.provider, i.providerInstallationId, i.accountId, i.accountLogin, i.accountType, i.baseUrl ?? null, i.state, JSON.stringify(i.permissions ?? {}), i.repositorySelection, i.credentialId ?? null, i.webhookSecretCredentialId ?? null, i.createdBy ?? null, i.createdAt, i.createdAt, i.autoScanEnabled ? 1 : 0, i.pipelinePath ?? null, i.branchFilter ?? null, i.discoverPullRequests ? 1 : 0, i.syncMembers ? 1 : 0, i.avatarUrl ?? null]);
    },
    async updateProviderInstallation(id, p) {
      return (await run(PG_SQL.updateProviderInstallation, [p.accountLogin, p.accountType, p.state, JSON.stringify(p.permissions ?? {}), p.repositorySelection, p.avatarUrl, p.updatedAt, id])) > 0;
    },
    async setProviderInstallationState(id, state, updatedAt) {
      return (await run(PG_SQL.setProviderInstallationState, [state, updatedAt, id])) > 0;
    },
    async touchProviderInstallationSync(id, at) {
      await run(PG_SQL.touchProviderInstallationSync, [at, at, id]);
    },
    async setProviderInstallationScan(id, p) {
      const dpr = p.discoverPullRequests === undefined ? null : p.discoverPullRequests ? 1 : 0;
      const sm = p.syncMembers === undefined ? null : p.syncMembers ? 1 : 0;
      return (await run(PG_SQL.setProviderInstallationScan, [p.autoScanEnabled ? 1 : 0, p.pipelinePath ?? null, p.branchFilter ?? null, dpr, sm, p.updatedAt, id])) > 0;
    },
    async touchProviderInstallationScan(id, at) {
      await run(PG_SQL.touchProviderInstallationScan, [at, at, id]);
    },
    async getProviderInstallation(id) {
      const row = await one(PG_SQL.getProviderInstallation, [id]);
      return row ? toProviderInstallation(row) : null;
    },
    async findInstallationByProviderInstallationId(configId, providerInstallationId) {
      const row = await one(PG_SQL.findInstallationByProviderInstallationId, [configId, providerInstallationId]);
      return row ? toProviderInstallation(row) : null;
    },
    async findInstallationByRepository(configId, providerRepositoryId) {
      const row = await one(PG_SQL.findInstallationByRepository, [configId, providerRepositoryId]);
      return row ? toProviderInstallation(row) : null;
    },
    async listProviderInstallations(opts = {}) {
      return (await rows(PG_SQL.listProviderInstallations, [opts.limit ?? 500])).map(toProviderInstallation);
    },
    async listWorkspaceInstallations(workspaceId) {
      return (await rows(PG_SQL.listWorkspaceInstallations, [workspaceId])).map(toProviderInstallation);
    },
    async deleteProviderInstallation(id) {
      return tx(async (c) => {
        await c.query(PG_SQL.deleteInstallationRepositories, [id]);
        return (await c.query(PG_SQL.deleteProviderInstallation, [id])).rowCount! > 0;
      });
    },
    async countInstallationRepositories(installationId) {
      const row = await one(PG_SQL.countInstallationRepositories, [installationId]);
      return num(row?.n ?? 0);
    },
    async syncProviderRepositories(installationId, repos, syncedAt) {
      await tx(async (c) => {
        const keep = repos.map((r) => r.providerRepositoryId);
        if (keep.length > 0) {
          const marks = keep.map((_, idx) => `$${idx + 2}`).join(", ");
          await c.query(`DELETE FROM provider_repositories WHERE installation_id = $1 AND provider_repository_id NOT IN (${marks})`, [installationId, ...keep]);
        } else {
          await c.query("DELETE FROM provider_repositories WHERE installation_id = $1", [installationId]);
        }
        for (const r of repos) {
          await c.query(PG_SQL.upsertProviderRepository, [r.id, installationId, r.providerRepositoryId, r.owner, r.name, r.fullName, r.cloneUrl, r.webUrl, r.defaultBranch ?? null, r.visibility ?? null, r.archived ? 1 : 0, JSON.stringify(r.metadata ?? {}), syncedAt]);
        }
      });
    },
    async listInstallationRepositories(installationId, opts = {}) {
      const where = ["installation_id = $1"];
      const args: unknown[] = [installationId];
      if (opts.query !== undefined && opts.query.trim() !== "") { args.push(`%${opts.query.trim()}%`); where.push(`(full_name ILIKE $${args.length} OR name ILIKE $${args.length})`); }
      args.push(opts.limit ?? 50); const limitArg = args.length;
      args.push(opts.offset ?? 0); const offsetArg = args.length;
      return (await rows(`SELECT * FROM provider_repositories WHERE ${where.join(" AND ")} ORDER BY full_name ASC LIMIT $${limitArg} OFFSET $${offsetArg}`, args)).map(toProviderRepository);
    },
    async getProviderRepository(installationId, providerRepositoryId) {
      const row = await one(PG_SQL.getProviderRepository, [installationId, providerRepositoryId]);
      return row ? toProviderRepository(row) : null;
    },
    async createProjectRepositoryLink(l) {
      await run(PG_SQL.createProjectRepositoryLink, [l.projectId, l.workspaceId, l.installationId, l.providerRepositoryId, l.defaultBranch ?? null, l.pipelinePath, l.triggers != null ? JSON.stringify(l.triggers) : null, l.branch ?? null, l.managed ? 1 : 0, l.lastScanSha ?? null, l.createdAt, l.createdAt]);
    },
    async getProjectRepositoryLink(projectId) {
      const row = await one(PG_SQL.getProjectRepositoryLink, [projectId]);
      return row ? toProjectRepositoryLink(row) : null;
    },
    async findLinkForRepository(installationId, providerRepositoryId) {
      const row = await one(PG_SQL.findLinkForRepository, [installationId, providerRepositoryId]);
      return row ? toProjectRepositoryLink(row) : null;
    },
    async findLinkForRepositoryBranch(installationId, providerRepositoryId, branch) {
      const row = await one(PG_SQL.findLinkForRepositoryBranch, [installationId, providerRepositoryId, branch, branch]);
      return row ? toProjectRepositoryLink(row) : null;
    },
    async listLinksForInstallation(installationId) {
      return (await rows(PG_SQL.listLinksForInstallation, [installationId])).map(toProjectRepositoryLink);
    },
    async setLinkScanSha(projectId, sha) {
      return (await run(PG_SQL.setLinkScanSha, [sha ?? null, projectId])) > 0;
    },
    async reassignRunsProject(fromProjectId, toProjectId) {
      return await run(PG_SQL.reassignRunsProject, [toProjectId, fromProjectId]);
    },
    async listWorkspaceRepositoryLinks(workspaceId) {
      return (await rows(PG_SQL.listWorkspaceRepositoryLinks, [workspaceId])).map(toProjectRepositoryLink);
    },
    async setProjectRepositoryLinkTriggers(projectId, triggers, at) {
      return (await run(PG_SQL.setProjectRepositoryLinkTriggers, [triggers != null ? JSON.stringify(triggers) : null, at, projectId])) > 0;
    },
    async deleteProjectRepositoryLink(projectId) {
      return (await run(PG_SQL.deleteProjectRepositoryLink, [projectId])) > 0;
    },
    async insertProviderDelivery(d) {
      await run(PG_SQL.insertProviderDelivery, [d.id, d.installationId ?? null, d.provider, d.providerDeliveryId, d.eventType, d.signatureValid ? 1 : 0, d.status, d.receivedAt, d.event != null ? JSON.stringify(d.event) : null]);
    },
    async getProviderDeliveryByProviderId(provider, providerDeliveryId) {
      const row = await one(PG_SQL.getProviderDeliveryByProviderId, [provider, providerDeliveryId]);
      return row ? toProviderDelivery(row) : null;
    },
    async getProviderDelivery(id) {
      const row = await one(PG_SQL.getProviderDelivery, [id]);
      return row ? toProviderDelivery(row) : null;
    },
    async listWorkspaceDeliveries(workspaceId, opts = {}) {
      const where = ["i.workspace_id = $1"];
      const args: unknown[] = [workspaceId];
      if (opts.before !== undefined) { args.push(opts.before); where.push(`d.received_at < $${args.length}`); }
      args.push(opts.limit ?? 50); const limitArg = args.length;
      return (await rows(`SELECT d.* FROM provider_deliveries d JOIN provider_installations i ON d.installation_id = i.id WHERE ${where.join(" AND ")} ORDER BY d.received_at DESC LIMIT $${limitArg}`, args)).map(toProviderDelivery);
    },
    async listPendingDeliveries(opts) {
      return (await rows(PG_SQL.listPendingDeliveries, [opts.receivedBefore, opts.maxAttempts, opts.limit ?? 50])).map(toProviderDelivery);
    },
    async updateProviderDeliveryStatus(id, p) {
      return (await run(PG_SQL.updateProviderDeliveryStatus, [p.status, p.processedAt ?? null, p.attemptCount, p.lastError ?? null, id])) > 0;
    },
    async consumeInstallStateNonce(nonce, expiresAt) {
      return (await run(PG_SQL.consumeInstallStateNonce, [nonce, expiresAt])) > 0;
    },
    async pruneInstallStateNonces(nowMs) {
      return await run(PG_SQL.pruneInstallStateNonces, [nowMs]);
    },
    async upsertCommits(commitRows) {
      await tx(async (c) => {
        for (const r of commitRows) {
          await c.query(PG_SQL.upsertCommit, [r.providerRepositoryId, r.sha, r.message, r.authorName ?? null, r.authorEmail ?? null, r.authoredAt ?? null, r.fetchedAt]);
        }
      });
    },
    async getCommitForRun(runId) {
      const row = await one(PG_SQL.getCommitForRun, [runId]);
      return row ? toCommit(row) : null;
    },
    async listRunShasMissingCommit(limit) {
      return (await rows(PG_SQL.listRunShasMissingCommit, [limit])).map((r) => ({ providerRepositoryId: String(r.provider_repository_id), sha: String(r.sha) }));
    },
    async getProviderConfig(id) {
      const row = await one(PG_SQL.getProviderConfig, [id]);
      return row ? toSourceControlProviderConfig(row) : null;
    },
    async listProviderConfigs() {
      return (await rows(PG_SQL.listProviderConfigs, [])).map(toSourceControlProviderConfig);
    },
    async upsertProviderConfig(c) {
      await run(PG_SQL.upsertProviderConfig, [c.id, c.provider, c.label ?? null, c.enabled ? 1 : 0, c.appId ?? null, c.appSlug ?? null, c.clientId ?? null, c.baseUrl ?? null, c.secretCredentialId ?? null, c.createdAt, c.updatedAt]);
    },
    async deleteProviderConfig(id) {
      return (await run(PG_SQL.deleteProviderConfig, [id])) > 0;
    },
    async registerWorker(w) {
      await run(PG_SQL.registerWorker, [w.id, w.host, w.pid, w.concurrency, JSON.stringify(w.labels), JSON.stringify(w.capabilities), w.version, w.protocol, w.startedAt, w.lastSeen, w.identity ?? null, w.trusted ? 1 : 0, JSON.stringify(w.trustedLabels ?? []), w.proxyMode ?? null, w.proxyRevision ?? null]);
    },
    async heartbeatWorker(id, p) {
      await run(PG_SQL.heartbeatWorker, [p.active, p.lastSeen, id]);
    },
    async listWorkers() {
      return (await rows(PG_SQL.listWorkers)).map(toWorker);
    },
    async setWorkerDraining(id, draining) {
      return (await run(PG_SQL.setWorkerDraining, [draining ? 1 : 0, id])) > 0;
    },
    async getWorkerDraining(id) {
      const row = await one(PG_SQL.getWorkerDraining, [id]);
      return row !== undefined && num(row.draining) === 1;
    },
    async removeWorker(id) {
      return (await run(PG_SQL.removeWorker, [id])) > 0;
    },
    async upsertWorkerIdentity(i) {
      await run(PG_SQL.upsertWorkerIdentity, [i.name, i.tokenHash, JSON.stringify(i.trustedLabels), i.createdAt]);
    },
    async verifyWorkerIdentity(name, tokenHash, now) {
      const row = await one(PG_SQL.getWorkerIdentityForVerify, [name]);
      if (row === undefined || num(row.revoked) === 1 || String(row.token_hash) !== tokenHash) return null;
      await run(PG_SQL.touchWorkerIdentitySeen, [now, name]);
      return { name: String(row.name), trustedLabels: strArray(row.trusted_labels) };
    },
    async getWorkerIdentity(name) {
      const row = await one(PG_SQL.getWorkerIdentity, [name]);
      return row === undefined ? null : toWorkerIdentity(row);
    },
    async listWorkerIdentities() {
      return (await rows(PG_SQL.listWorkerIdentities)).map(toWorkerIdentity);
    },
    async setWorkerIdentityTrustedLabels(name, labels) {
      return (await run(PG_SQL.setWorkerIdentityTrustedLabels, [JSON.stringify(labels), name])) > 0;
    },
    async rotateWorkerIdentityToken(name, tokenHash) {
      return (await run(PG_SQL.rotateWorkerIdentityToken, [tokenHash, name])) > 0;
    },
    async setWorkerIdentityRevoked(name, revoked) {
      return (await run(PG_SQL.setWorkerIdentityRevoked, [revoked ? 1 : 0, name])) > 0;
    },
    async deleteWorkerIdentity(name) {
      return (await run(PG_SQL.deleteWorkerIdentity, [name])) > 0;
    },
    async getMeta(key) {
      const row = await one(PG_SQL.getMeta, [key]);
      return row === undefined ? null : String(row.value);
    },
    async setMeta(key, value) {
      await run(PG_SQL.setMeta, [key, value]);
    },
    async deleteMeta(key) {
      await run(PG_SQL.deleteMeta, [key]);
    },
    async getOutboundProxy() {
      const r = await one(PG_SQL.getOutboundProxy);
      if (r === undefined) return null;
      return {
        enabled: num(r.enabled ?? 0) === 1,
        url: r.url === null ? null : String(r.url),
        username: r.username === null ? null : String(r.username),
        passwordEnc: r.password_enc === null ? null : String(r.password_enc),
        noProxy: JSON.parse(String(r.no_proxy)) as string[],
        source: String(r.source) as "ui" | "file",
        revision: num(r.revision),
        updatedAt: num(r.updated_at),
        updatedBy: String(r.updated_by),
      };
    },
    async putOutboundProxy(row) {
      await run(PG_SQL.putOutboundProxy, [row.enabled ? 1 : 0, row.url, row.username, row.passwordEnc, JSON.stringify(row.noProxy), row.source, row.revision, row.updatedAt, row.updatedBy]);
      return row;
    },
    async getSmtpConfig() {
      const r = await one(PG_SQL.getSmtpConfig);
      if (r === undefined) return null;
      return {
        enabled: num(r.enabled ?? 0) === 1,
        host: r.host === null ? null : String(r.host),
        port: num(r.port),
        tls: String(r.tls) as "starttls" | "tls" | "none",
        username: r.username === null ? null : String(r.username),
        passwordEnc: r.password_enc === null ? null : String(r.password_enc),
        fromAddress: r.from_address === null ? null : String(r.from_address),
        replyTo: r.reply_to === null ? null : String(r.reply_to),
        externalBaseUrl: r.external_base_url === null ? null : String(r.external_base_url),
        timeoutMs: num(r.timeout_ms),
        maxAttempts: num(r.max_attempts),
        rateLimitsJson: r.rate_limits_json === null ? null : String(r.rate_limits_json),
        source: String(r.source) as "ui" | "file",
        revision: num(r.revision),
        updatedAt: num(r.updated_at),
        updatedBy: String(r.updated_by),
      };
    },
    async putSmtpConfig(row) {
      await run(PG_SQL.putSmtpConfig, [
        row.enabled ? 1 : 0,
        row.host,
        row.port,
        row.tls,
        row.username,
        row.passwordEnc,
        row.fromAddress,
        row.replyTo,
        row.externalBaseUrl,
        row.timeoutMs,
        row.maxAttempts,
        row.rateLimitsJson,
        row.source,
        row.revision,
        row.updatedAt,
        row.updatedBy,
      ]);
      return row;
    },
    async listAnnouncements() {
      return (await rows(PG_SQL.listAnnouncements)).map(toAnnouncement);
    },
    async listActiveAnnouncements(now: number) {
      return (await rows(PG_SQL.listActiveAnnouncements, [now, now])).map(toAnnouncement);
    },
    async getAnnouncement(id: string) {
      const r = await one(PG_SQL.getAnnouncement, [id]);
      return r === undefined ? null : toAnnouncement(r);
    },
    async insertAnnouncement(row) {
      await run(PG_SQL.insertAnnouncement, [row.id, row.title, row.body, row.level, row.enabled ? 1 : 0, row.dismissible ? 1 : 0, row.priority, JSON.stringify(row.targetRoles), row.startsAt, row.endsAt, row.createdAt, row.updatedAt, row.createdBy, row.updatedBy]);
      return row;
    },
    async updateAnnouncement(id, patch) {
      const existing = await one(PG_SQL.getAnnouncement, [id]);
      if (existing === undefined) return null;
      const next = { ...toAnnouncement(existing), ...patch };
      await run(PG_SQL.updateAnnouncement, [next.title, next.body, next.level, next.enabled ? 1 : 0, next.dismissible ? 1 : 0, next.priority, JSON.stringify(next.targetRoles), next.startsAt, next.endsAt, next.updatedAt, next.updatedBy, id]);
      return next;
    },
    async deleteAnnouncement(id: string) {
      return (await run(PG_SQL.deleteAnnouncement, [id])) > 0;
    },
    async addArtifact(a) {
      await run(PG_SQL.addArtifact, [a.runId, a.stageId, a.name, a.sizeBytes, a.sha256, a.createdAt]);
    },
    async listArtifacts(runId) {
      return (await rows(PG_SQL.listArtifacts, [runId])).map(toArtifact);
    },
    async artifactUsage() {
      const row = (await one(PG_SQL.artifactUsage))!;
      return { count: num(row.count), bytes: num(row.bytes) };
    },
    async appendAudit(e) {
      await run(PG_SQL.appendAudit, [e.at, e.actor, e.action, e.target, e.workspaceId ?? null, e.details ?? null]);
    },
    async listAudit(opts = {}) {
      const where: string[] = [];
      const args: (string | number)[] = [];
      if (opts.target !== undefined) {
        args.push(opts.target);
        where.push(`target = $${args.length}`);
      }
      if (opts.actor !== undefined) {
        args.push(opts.actor);
        where.push(`actor = $${args.length}`);
      }
      if (opts.workspaceId !== undefined) {
        args.push(opts.workspaceId);
        where.push(`workspace_id = $${args.length}`);
      }
      if (opts.before !== undefined) {
        args.push(opts.before);
        where.push(`seq < $${args.length}`);
      }
      const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      args.push(opts.limit ?? 200);
      return (await rows(`SELECT * FROM audit ${clause} ORDER BY seq DESC LIMIT $${args.length}`, args)).map(toAudit);
    },
    async backup() {
      // No in-process snapshot like SQLite's VACUUM INTO. This message is what
      // the operator sees from GET /api/admin/backup, so make it actionable.
      throw new Error(
        "this endpoint snapshots the local SQLite store only; on PostgreSQL back up with pg_dump or pg_basebackup (and your artifact bucket separately)",
      );
    },
    async close() {
      await pool.end();
    },
  };
}
