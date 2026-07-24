/**
 * On-disk log access for run detail and the paged/download log endpoints.
 *
 * Logs live at `<logsRoot>/<runId>/logs/<stageId>.log`. The run-detail payload
 * keeps only a trailing slice of each large log inline (so polling it stays
 * cheap); the full text is reachable through {@link readStageLogChunk} (paged by
 * byte offset) and {@link streamRunLogs} (a single streamed download). Nothing
 * here ever loads a whole multi-megabyte log into a JSON response.
 */
import { basename } from "node:path";
import type { ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import type { ArtifactStore, LogStore } from "@flowwright/runtime";
import type { StageDto, StageLogChunkDto } from "@flowwright/api-contract";

/** Max bytes of a stage log kept inline in the run-detail payload (a tail). */
export const MAX_INLINE_LOG = 256 * 1024;
/** Default and ceiling slice sizes for the paged log endpoint. */
export const DEFAULT_LOG_LIMIT = 64 * 1024;
export const MAX_LOG_LIMIT = 1024 * 1024;

/** Read the trailing `max` bytes of a stage log for the run-detail payload.
 * Returns null when the log does not exist. */
export async function readStageLogTail(
  store: LogStore,
  runId: string,
  stageId: string,
  max = MAX_INLINE_LOG,
): Promise<{ content: string; size: number; truncated: boolean } | null> {
  const size = await store.stageSize(runId, stageId);
  if (size === null) return null;
  if (size <= max) {
    const chunk = await store.readStageRange(runId, stageId, 0, size);
    return { content: chunk.toString("utf8"), size, truncated: false };
  }
  const chunk = await store.readStageRange(runId, stageId, size - max, max);
  return { content: chunk.toString("utf8"), size, truncated: true };
}

/** A byte-range slice of one stage's log, clamped to the log's bounds. */
export async function readStageLogChunk(
  store: LogStore,
  runId: string,
  stageId: string,
  after: number,
  limit: number,
): Promise<StageLogChunkDto> {
  const size = (await store.stageSize(runId, stageId)) ?? 0;
  const offset = Math.min(Math.max(0, Math.floor(after)), size);
  const length = Math.min(Math.max(0, Math.floor(limit)), size - offset);
  const content = length > 0 ? (await store.readStageRange(runId, stageId, offset, length)).toString("utf8") : "";
  const nextOffset = offset + length;
  return { stageId, offset, content, nextOffset, size, eof: nextOffset >= size };
}

/** Stream every stage log of a run, in stage order, as one `text/plain`
 * attachment. Streamed from the store (never fully buffered) so a huge run
 * downloads without spiking server memory. Ends the response. */
export async function streamRunLogs(
  res: ServerResponse,
  store: LogStore,
  runId: string,
  stages: StageDto[],
): Promise<void> {
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "content-disposition": `attachment; filename="${runId}.log"`,
    "cache-control": "no-cache",
  });
  for (const s of stages) {
    res.write(`\n══ ${s.name} (${s.status}) ══\n`);
    const stream = await store.openStage(runId, s.stageId);
    if (stream === null) continue;
    await pipeInto(res, stream);
  }
  res.end();
}

function pipeInto(res: ServerResponse, stream: Readable): Promise<void> {
  return new Promise((resolve) => {
    stream.on("error", () => resolve()); // skip an unreadable log, keep going
    stream.on("end", () => resolve());
    stream.on("data", (chunk) => res.write(chunk));
  });
}

/** Stream one collected artifact as a download  from the {@link ArtifactStore},
 * guarded against path traversal by the store. Returns false (caller sends 404)
 * when the artifact isn't found. */
export async function serveArtifact(res: ServerResponse, store: ArtifactStore, runId: string, name: string): Promise<boolean> {
  const opened = await store.open(runId, name);
  if (opened === null) return false;
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": String(opened.size),
    "content-disposition": `attachment; filename="${basename(name)}"`,
    "cache-control": "no-cache",
  });
  opened.stream.on("error", () => res.end());
  opened.stream.pipe(res);
  return true;
}
