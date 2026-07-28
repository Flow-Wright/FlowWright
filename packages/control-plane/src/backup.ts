/**
 * Stream a fresh, consistent DB snapshot as an attachment download (backup).
 * Framework-independent so the Nest host and tests serve byte-identical bytes.
 * Writes the snapshot to a temp
 * file (avoids exposing a server-side write path to the caller), pipes it, then
 * drops it.
 */
import type { ServerResponse } from "node:http";
import { createReadStream, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { RunStore } from "@flowwright/runtime";

/** Returns whether a snapshot was actually served — the caller audits the outcome,
 * since a store with no in-process snapshot answers 501 and nothing happened. */
export async function serveBackup(res: ServerResponse, store: RunStore): Promise<boolean> {
  const tmp = join(tmpdir(), `fw-backup-${randomBytes(8).toString("hex")}.db`);
  // Awaited: a store with no in-process snapshot (PostgreSQL) rejects here, and
  // an unobserved rejection takes the process down — after the 200 below has
  // already gone out, so the caller downloads a zero-byte file that looks real.
  try {
    await store.backup(tmp);
  } catch (err) {
    res.writeHead(501, { "content-type": "application/json", "cache-control": "no-cache" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : "backup failed" }));
    return false;
  }
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-disposition": `attachment; filename="flowwright-backup.db"`,
    "cache-control": "no-cache",
  });
  await new Promise<void>((resolve) => {
    const stream = createReadStream(tmp);
    stream.on("error", () => resolve());
    stream.on("end", () => resolve());
    stream.pipe(res);
  });
  rmSync(tmp, { force: true });
  return true;
}
