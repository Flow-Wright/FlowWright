/**
 * Encryption for stored credential values. Values are encrypted at rest with
 * AES-256-GCM and decrypted only in the executing process's memory — decrypted
 * material is bound into a run just-in-time and redacted from its output, so a
 * value never enters the execution-plan IR, the durable event log, or on-disk logs.
 *
 * The key comes from `FW_SECRET_KEY` (32 bytes as 64-hex or base64). If unset,
 * a key is generated once and persisted to `<stateDir>/secret.key` (mode 600) —
 * "encrypted at rest" for single-host self-hosting; set `FW_SECRET_KEY` from a
 * secret manager for stronger separation.
 *
 * Values are encrypted before persistence and decrypted only when preparing a
 * run environment.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Load (or generate + persist) the 32-byte secret key. */
export function loadSecretKey(stateDir: string, envKey?: string): Buffer {
  if (envKey !== undefined && envKey.trim() !== "") {
    const key = parseKey(envKey.trim());
    if (key.length !== 32) throw new Error("FW_SECRET_KEY must be 32 bytes (64 hex chars or base64)");
    return key;
  }
  const keyPath = join(stateDir, "secret.key");
  if (existsSync(keyPath)) return parseKey(readFileSync(keyPath, "utf8").trim());
  const key = randomBytes(32);
  writeFileSync(keyPath, key.toString("hex"), { mode: 0o600 });
  try {
    chmodSync(keyPath, 0o600);
  } catch {
    /* best-effort on platforms without POSIX modes */
  }
  return key;
}

function parseKey(s: string): Buffer {
  return Buffer.from(s, /^[0-9a-f]{64}$/i.test(s) ? "hex" : "base64");
}

/** Parse + validate a 32-byte root key (64-hex or base64). Throws otherwise. */
export function parseRootKey(s: string): Buffer {
  const key = parseKey(s.trim());
  if (key.length !== 32) throw new Error("root key must be 32 bytes (64 hex chars or base64)");
  return key;
}

/** Encrypt a value → `v1:<iv>:<tag>:<ciphertext>` (all base64). */
export function encryptSecret(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

/** Decrypt a `v1:` blob. Throws on a bad key or tampered ciphertext (GCM auth). */
export function decryptSecret(key: Buffer, blob: string): string {
  const parts = blob.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") throw new Error("unrecognized secret format");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parts[1]!, "base64"));
  decipher.setAuthTag(Buffer.from(parts[2]!, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(parts[3]!, "base64")), decipher.final()]).toString("utf8");
}

/** Build a redactor that masks every (non-trivial) secret value in output text. */
export function buildRedactor(values: string[]): (text: string) => string {
  const secrets = [...new Set(values)].filter((v) => v.length >= 3).sort((a, b) => b.length - a.length);
  if (secrets.length === 0) return (t) => t;
  return (text) => {
    let out = text;
    for (const v of secrets) out = out.split(v).join("***");
    return out;
  };
}

/**
 * An incremental redactor (satisfies the runtime's `Redactor`): values can be
 * registered as they are resolved per stage, so a credential resolved
 * just-in-time is masked in that stage's very first output chunk.
 */
export interface MutableRedactor {
  redact(text: string): string;
  register(values: readonly string[]): void;
}

export function createMutableRedactor(initial: readonly string[] = []): MutableRedactor {
  const set = new Set<string>();
  let sorted: string[] = [];
  const rebuild = (): void => {
    sorted = [...set].filter((v) => v.length >= 3).sort((a, b) => b.length - a.length);
  };
  const register = (values: readonly string[]): void => {
    let changed = false;
    for (const v of values) {
      if (typeof v === "string" && v.length > 0 && !set.has(v)) {
        set.add(v);
        changed = true;
      }
    }
    if (changed) rebuild();
  };
  register(initial);
  return {
    register,
    redact(text) {
      let out = text;
      for (const v of sorted) out = out.split(v).join("***");
      return out;
    },
  };
}
