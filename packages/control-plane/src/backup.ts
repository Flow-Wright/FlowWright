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

export async function serveBackup(res: ServerResponse, store: RunStore): Promise<void> {
  const tmp = join(tmpdir(), `fw-backup-${randomBytes(8).toString("hex")}.db`);
  store.backup(tmp);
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
}
