/**
 * Minimal POSIX ustar pack/unpack for shipping a file or directory tree as one
 * gzipped blob — the S3 cache store's object format and the transfer format
 * container executors use to seed/retrieve a remote workspace. Node ships no
 * tar reader, so this is a small self-contained one — regular files only
 * (no symlinks/devices; foreign entries are skipped on unpack).
 *
 * The archived blob is prefixed with a single type byte (0 = directory root,
 * 1 = single file) so restore can reconstruct the original shape faithfully.
 */
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;

function octal(buf: Buffer, value: number, offset: number, len: number): void {
  buf.write(value.toString(8).padStart(len - 1, "0") + "\0", offset, len, "ascii");
}

function splitName(name: string): { name: string; prefix: string } {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: "" };
  for (let i = name.length - 100; i < name.length; i++) {
    if (name[i] === "/") {
      const prefix = name.slice(0, i);
      const rest = name.slice(i + 1);
      if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { name: rest, prefix };
    }
  }
  return { name: name.slice(-100), prefix: "" };
}

function header(name: string, size: number): Buffer {
  const buf = Buffer.alloc(BLOCK);
  const split = splitName(name);
  buf.write(split.name, 0, 100, "utf8");
  octal(buf, 0o644, 100, 8);
  octal(buf, 0, 108, 8);
  octal(buf, 0, 116, 8);
  octal(buf, size, 124, 12);
  octal(buf, 0, 136, 12);
  buf.write("        ", 148, 8, "ascii");
  buf.write("0", 156, 1, "ascii"); // regular file
  buf.write("ustar\0", 257, 6, "ascii");
  buf.write("00", 263, 2, "ascii");
  if (split.prefix !== "") buf.write(split.prefix, 345, 155, "utf8");
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += buf[i]!;
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return buf;
}

interface Entry {
  name: string;
  data: Buffer;
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) yield* walk(full);
    else if (st.isFile()) yield full;
  }
}

/** Pack a file or directory tree into a gzipped tar, prefixed with a type byte. */
export function packPath(srcPath: string): Buffer {
  const st = statSync(srcPath);
  const entries: Entry[] = [];
  let isFile = 0;
  if (st.isFile()) {
    isFile = 1;
    entries.push({ name: "data", data: readFileSync(srcPath) });
  } else {
    for (const file of walk(srcPath)) {
      entries.push({ name: relative(srcPath, file).split(sep).join("/"), data: readFileSync(file) });
    }
  }
  const blocks: Buffer[] = [];
  for (const e of entries) {
    blocks.push(header(e.name, e.data.byteLength), e.data);
    const pad = (BLOCK - (e.data.byteLength % BLOCK)) % BLOCK;
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(BLOCK * 2)); // two zero blocks terminate the archive
  return Buffer.concat([Buffer.from([isFile]), gzipSync(Buffer.concat(blocks))]);
}

function readOctal(buf: Buffer, offset: number, len: number): number {
  const s = buf.toString("ascii", offset, offset + len).replace(/\0.*$/, "").trim();
  return s === "" ? 0 : parseInt(s, 8);
}

function readName(buf: Buffer): string {
  const name = buf.toString("utf8", 0, 100).replace(/\0.*$/, "");
  const prefix = buf.toString("utf8", 345, 500).replace(/\0.*$/, "");
  return prefix !== "" ? `${prefix}/${name}` : name;
}

/** Unpack a {@link packPath} blob into `destPath`, reconstructing file/dir shape. */
export function unpackInto(blob: Buffer, destPath: string): void {
  const isFile = blob[0] === 1;
  const tar = gunzipSync(blob.subarray(1));
  const entries: Entry[] = [];
  let pos = 0;
  while (pos + BLOCK <= tar.byteLength) {
    const head = tar.subarray(pos, pos + BLOCK);
    if (head.every((b) => b === 0)) break; // terminator
    const name = readName(head);
    const size = readOctal(head, 124, 12);
    const typeflag = head[156];
    pos += BLOCK;
    // Only regular files: a foreign archive (e.g. busybox tar from a container
    // workspace) also carries directory/link entries — skip them.
    if (typeflag === 0x30 || typeflag === 0) entries.push({ name, data: tar.subarray(pos, pos + size) });
    pos += Math.ceil(size / BLOCK) * BLOCK;
  }
  if (isFile) {
    mkdirSync(dirname(destPath), { recursive: true });
    writeFileSync(destPath, entries[0]?.data ?? Buffer.alloc(0));
    return;
  }
  for (const e of entries) {
    const out = join(destPath, e.name);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, e.data);
  }
}
