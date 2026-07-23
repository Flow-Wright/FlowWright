/**
 * TOTP + recovery-code primitives for multi-factor auth.
 *
 * Hand-rolled on `node:crypto` — no dependency — so the RFC 6238 behavior is
 * fully covered by test vectors and there is no supply-chain surface for the
 * factor that guards privileged access. TOTP profile is fixed at SHA-1 / 6
 * digits / 30s / ±1 step, the profile common authenticator apps expect.
 *
 * Secrets are Base32 strings (what authenticator apps consume); the caller
 * encrypts them at rest through the existing AES-256-GCM envelope. Recovery
 * codes are returned once and persisted only as a versioned SHA-256 hash.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// RFC 4648 Base32 alphabet, no padding — the alphabet authenticator apps use.
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s=]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error("invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP: HMAC-SHA1 of the big-endian counter, dynamic truncation. */
function hotp(key: Buffer, counter: number, digits: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", key).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0xf;
  const bin =
    ((mac[offset]! & 0x7f) << 24) | ((mac[offset + 1]! & 0xff) << 16) | ((mac[offset + 2]! & 0xff) << 8) | (mac[offset + 3]! & 0xff);
  return (bin % 10 ** digits).toString().padStart(digits, "0");
}

export interface TotpOptions {
  now?: number; // epoch ms
  period?: number; // seconds
  digits?: number;
}

/** The TOTP code for `secret` at `now` — the RFC 6238 time-step of HOTP. */
export function generateTotp(secret: string, opts: TotpOptions = {}): string {
  const period = opts.period ?? 30;
  const digits = opts.digits ?? 6;
  const counter = Math.floor((opts.now ?? Date.now()) / 1000 / period);
  return hotp(base32Decode(secret), counter, digits);
}

export interface TotpVerifyOptions extends TotpOptions {
  /** Reject any accepted step at or below this counter (replay / stale). */
  lastCounter?: number | null;
  /** Adjacent time steps accepted on each side; defaults to 1. */
  window?: number;
}

/**
 * Verify a submitted code. Returns the accepted time-step counter (so the caller
 * can persist it and reject reuse), or null on any failure. Accepts the current
 * step ±`window`. A code matching a step at or below `lastCounter` is a replay
 * and is rejected. Constant-time comparison after normalization.
 */
export function verifyTotp(secret: string, code: string, opts: TotpVerifyOptions = {}): number | null {
  const period = opts.period ?? 30;
  const digits = opts.digits ?? 6;
  const window = opts.window ?? 1;
  const normalized = code.replace(/\s/g, "");
  if (normalized.length !== digits || !/^\d+$/.test(normalized)) return null;
  let key: Buffer;
  try {
    key = base32Decode(secret);
  } catch {
    return null;
  }
  const current = Math.floor((opts.now ?? Date.now()) / 1000 / period);
  for (let i = -window; i <= window; i++) {
    const counter = current + i;
    if (counter < 0) continue;
    if (constantTimeEqual(hotp(key, counter, digits), normalized)) {
      if (opts.lastCounter != null && counter <= opts.lastCounter) return null;
      return counter;
    }
  }
  return null;
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Generate a fresh Base32 TOTP secret with 160 bits of entropy. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The `otpauth://` provisioning URI the web app renders as a QR code locally. */
export function totpUri(opts: { secret: string; account: string; issuer?: string }): string {
  const issuer = opts.issuer ?? "FlowWright";
  const label = encodeURIComponent(`${issuer}:${opts.account}`);
  const params = new URLSearchParams({ secret: opts.secret, issuer, algorithm: "SHA1", digits: "6", period: "30" });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** Strip grouping/whitespace and upper-case so display and stored forms match. */
export function normalizeRecoveryCode(input: string): string {
  return input.replace(/[\s-]/g, "").toUpperCase();
}

/** Versioned SHA-256 of the normalized code — the only form persisted. */
export function hashRecoveryCode(normalized: string): string {
  return `v1:${createHash("sha256").update(normalized).digest("hex")}`;
}

export interface RecoveryCode {
  /** Grouped, human-readable form shown once at generation. */
  display: string;
  /** The stored `code_hash`. */
  hash: string;
}

/** Generate single-use 128-bit recovery codes that are shown once. */
export function generateRecoveryCodes(count = 10): RecoveryCode[] {
  return Array.from({ length: count }, () => {
    const normalized = base32Encode(randomBytes(16)); // 128 bits → 26 Base32 chars
    return { display: normalized.match(/.{1,4}/g)!.join("-"), hash: hashRecoveryCode(normalized) };
  });
}
