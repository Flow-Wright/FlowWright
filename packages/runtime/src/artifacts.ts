/**
 * Artifact collection. After a run, the declared `produces` paths are
 * copied out of the (ephemeral) workspace into the shared per-run artifacts
 * directory, with integrity metadata (size + sha256), so any process — the
 * server, another worker — can list and retrieve them without ever touching the
 * worker's filesystem.
 *
 * This is the filesystem backend; the `ArtifactStore` shape is the seam a remote
 * (object-store) backend would implement later. Directories are flattened into
 * their constituent files so every artifact is a single, integrity-checked,
 * directly downloadable file.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { ArtifactStore } from "./artifact-store.js";

export interface CollectedArtifact {
  stageId: string;
  /** Path relative to the workspace, e.g. `dist/app.js` or `report.xml`. */
  name: string;
  sizeBytes: number;
  sha256: string;
}

/** Cap on files collected per run, so a stray `produces: ["."]` can't copy a
 * whole tree. Excess is dropped (and reported via the return-count gap). */
const MAX_FILES = 2000;

export interface CollectArtifactsOptions {
  /** Where the collected bytes are stored (filesystem today, object store later). */
  store: ArtifactStore;
  /** The run these artifacts belong to. */
  runId: string;
  /** The workspace the run executed in (produced paths are relative to it). */
  cwd: string;
  stages: ReadonlyArray<{ id: string; produces: readonly string[] }>;
}

/** Put each stage's declared outputs into the {@link ArtifactStore}, returning
 * their metadata. Missing paths and read errors are skipped (best-effort). */
export async function collectArtifacts(opts: CollectArtifactsOptions): Promise<CollectedArtifact[]> {
  const out: CollectedArtifact[] = [];
  const seen = new Set<string>();
  const cwd = resolve(opts.cwd);

  for (const stage of opts.stages) {
    for (const produced of stage.produces) {
      const src = resolve(cwd, produced);
      // Never escape the workspace.
      if (src !== cwd && !src.startsWith(cwd + sep)) continue;
      for (const file of walk(src)) {
        if (out.length >= MAX_FILES) return out;
        const name = relative(cwd, file).split(sep).join("/");
        if (name === "" || name.startsWith("..") || seen.has(name)) continue;
        let data: Buffer;
        try {
          data = readFileSync(file);
        } catch {
          continue; // unreadable — skip
        }
        try {
          await opts.store.put(opts.runId, name, data);
        } catch {
          continue; // store rejected (e.g. unsafe name) — skip
        }
        seen.add(name);
        out.push({ stageId: stage.id, name, sizeBytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") });
      }
    }
  }
  return out;
}

/** Yield every file under `path` (or just `path` if it is a file). */
function* walk(path: string): Generator<string> {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return; // missing path — nothing produced
  }
  if (st.isFile()) {
    yield path;
    return;
  }
  if (!st.isDirectory()) return;
  let entries: string[];
  try {
    entries = readdirSync(path);
  } catch {
    return;
  }
  for (const entry of entries.sort()) yield* walk(join(path, entry));
}
