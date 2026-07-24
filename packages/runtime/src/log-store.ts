/**
 * Per-stage log byte storage. The sibling of
 * {@link ArtifactStore} for log files: it abstracts *where a stage's log bytes
 * live* so the read paths (tail, paged chunk, full download, search) work against
 * any backend. `FileLogStore` is the historical `<root>/<runId>/logs/<stageId>.log`
 * layout; an S3-backed log/archive store implements the same interface later.
 *
 * Reads are byte-range oriented (paging/tail/search) — which maps cleanly onto an
 * object store's ranged GET. The write path (`putStage`) is used by the
 * after-run upload model; the worker still streams logs to local
 * scratch during execution via the history subscriber.
 */
import { closeSync, createReadStream, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";

export interface LogStore {
  /** Store a stage's full log bytes. */
  putStage(runId: string, stageId: string, data: Buffer): Promise<void>;
  /** Byte size of a stage log, or null if it does not exist. */
  stageSize(runId: string, stageId: string): Promise<number | null>;
  /** Read `[start, start+length)` of a stage log (clamped; empty if out of range). */
  readStageRange(runId: string, stageId: string, start: number, length: number): Promise<Buffer>;
  /** A readable stream of a stage's whole log, or null if absent (for download). */
  openStage(runId: string, stageId: string): Promise<Readable | null>;
  /** Delete every log of a run (retention GC). */
  delete(runId: string): Promise<void>;
}

/** Filesystem-backed store under `<root>/<runId>/logs/<stageId>.log`. */
export class FileLogStore implements LogStore {
  constructor(private readonly root: string) {}

  private path(runId: string, stageId: string): string {
    return join(this.root, runId, "logs", `${stageId}.log`);
  }

  async putStage(runId: string, stageId: string, data: Buffer): Promise<void> {
    const file = this.path(runId, stageId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }

  async stageSize(runId: string, stageId: string): Promise<number | null> {
    try {
      return statSync(this.path(runId, stageId)).size;
    } catch {
      return null;
    }
  }

  async readStageRange(runId: string, stageId: string, start: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    let fd: number;
    try {
      fd = openSync(this.path(runId, stageId), "r");
    } catch {
      return Buffer.alloc(0);
    }
    try {
      const buf = Buffer.alloc(length);
      const read = readSync(fd, buf, 0, length, start);
      return read === length ? buf : buf.subarray(0, read);
    } finally {
      closeSync(fd);
    }
  }

  async openStage(runId: string, stageId: string): Promise<Readable | null> {
    if ((await this.stageSize(runId, stageId)) === null) return null;
    return createReadStream(this.path(runId, stageId));
  }

  async delete(runId: string): Promise<void> {
    rmSync(join(this.root, runId, "logs"), { recursive: true, force: true });
  }
}
