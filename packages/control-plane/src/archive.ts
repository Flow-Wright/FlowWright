/**
 * Minimal streaming tar.gz writer — bundle a run's collected artifacts (or
 * the ones under a path prefix, i.e. a "directory") into one downloadable
 * archive. Node ships no tar/zip writer, so this emits the POSIX ustar format
 * (simple, streamable) and pipes it through gzip. No dependencies.
 */
import { createGzip } from "node:zlib";
import type { ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import type { ArtifactStore } from "@flowwright/runtime";

function octal(buf: Buffer, value: number, offset: number, len: number): void {
  // `len` includes the trailing NUL: an 8-byte field is 7 octal digits + NUL.
  buf.write(value.toString(8).padStart(len - 1, "0") + "\0", offset, len, "ascii");
}

/** Split a path into ustar name (≤100) + prefix (≤155) on a slash when long. */
function splitName(name: string): { name: string; prefix: string } {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: "" };
  for (let i = name.length - 100; i < name.length; i++) {
    if (name[i] === "/") {
      const prefix = name.slice(0, i);
      const rest = name.slice(i + 1);
      if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { name: rest, prefix };
    }
  }
  return { name: name.slice(-100), prefix: "" }; // fallback: keep the suffix
}

/** A 512-byte ustar header for one regular file. */
export function tarHeader(name: string, size: number, mtimeMs: number): Buffer {
  const buf = Buffer.alloc(512);
  const split = splitName(name);
  buf.write(split.name, 0, 100, "utf8");
  octal(buf, 0o644, 100, 8); // mode
  octal(buf, 0, 108, 8); // uid
  octal(buf, 0, 116, 8); // gid
  octal(buf, size, 124, 12);
  octal(buf, Math.floor(mtimeMs / 1000), 136, 12);
  buf.write("        ", 148, 8, "ascii"); // checksum placeholder = 8 spaces
  buf.write("0", 156, 1, "ascii"); // typeflag: regular file
  buf.write("ustar\0", 257, 6, "ascii");
  buf.write("00", 263, 2, "ascii");
  if (split.prefix !== "") buf.write(split.prefix, 345, 155, "utf8");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i]!;
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return buf;
}

function pipeInto(gz: NodeJS.WritableStream, stream: Readable): Promise<void> {
  return new Promise((resolve) => {
    stream.on("data", (chunk) => gz.write(chunk));
    stream.on("end", () => resolve());
    stream.on("error", () => resolve()); // skip an unreadable file, keep the archive valid
  });
}

/** Stream `artifactNames` (relative to the run's artifacts dir) as a gzipped tar
 * attachment, reading bytes from the {@link ArtifactStore}. Ends the response. */
export async function streamArtifactsTarGz(
  res: ServerResponse,
  store: ArtifactStore,
  runId: string,
  artifactNames: string[],
  filename: string,
): Promise<void> {
  res.writeHead(200, {
    "content-type": "application/gzip",
    "content-disposition": `attachment; filename="${filename}"`,
    "cache-control": "no-cache",
  });
  const gz = createGzip();
  gz.pipe(res);
  const mtime = Date.now();
  for (const name of artifactNames) {
    const opened = await store.open(runId, name);
    if (opened === null) continue;
    gz.write(tarHeader(name, opened.size, mtime));
    await pipeInto(gz, opened.stream);
    const pad = (512 - (opened.size % 512)) % 512;
    if (pad > 0) gz.write(Buffer.alloc(pad));
  }
  gz.end(Buffer.alloc(1024)); // two zero blocks terminate the archive
}
