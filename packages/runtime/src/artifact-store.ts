/**
 * Artifact byte storage.
 *
 * The `ArtifactStore` abstracts *where the artifact bytes live* — separate from
 * the integrity metadata, which the `ArtifactRepository` (the run store) keeps.
 * Today the only backend is the local filesystem ({@link FileArtifactStore},
 * the historical `<logsRoot>/<runId>/artifacts/<name>` layout). An object-store
 * (S3-compatible) backend implements the same interface later, so a worker on a
 * different host can put outputs somewhere the server can get them — removing the
 * shared filesystem as the scaling boundary.
 */
import { createReadStream, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import type { Readable } from "node:stream";

export interface ArtifactStore {
  /** Store `data` as run `runId`'s artifact `name` (a workspace-relative path). */
  put(runId: string, name: string, data: Buffer): Promise<void>;
  /** Open a readable stream + byte size for an artifact, or null if absent. */
  open(runId: string, name: string): Promise<{ stream: Readable; size: number } | null>;
  /** Delete every artifact of a run (used by retention GC). */
  delete(runId: string): Promise<void>;
}

/** Filesystem-backed store under `<root>/<runId>/artifacts/<name>` (`root` is the
 * logs/runs root). Preserves the exact on-disk layout the readers expect. */
export class FileArtifactStore implements ArtifactStore {
  constructor(private readonly root: string) {}

  private dir(runId: string): string {
    return resolve(this.root, runId, "artifacts");
  }

  /** Resolve `name` under the run's artifacts dir, rejecting path traversal. */
  private path(runId: string, name: string): string | null {
    const root = this.dir(runId);
    const file = resolve(root, name);
    if (file !== root && !file.startsWith(root + sep)) return null;
    return file;
  }

  async put(runId: string, name: string, data: Buffer): Promise<void> {
    const file = this.path(runId, name);
    if (file === null) throw new Error(`unsafe artifact name: ${name}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }

  async open(runId: string, name: string): Promise<{ stream: Readable; size: number } | null> {
    const file = this.path(runId, name);
    if (file === null) return null;
    let size: number;
    try {
      const st = statSync(file);
      if (!st.isFile()) return null;
      size = st.size;
    } catch {
      return null;
    }
    return { stream: createReadStream(file), size };
  }

  async delete(runId: string): Promise<void> {
    rmSync(this.dir(runId), { recursive: true, force: true });
  }
}
