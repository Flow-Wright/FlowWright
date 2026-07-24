/**
 * Dedicated abuse boundary for the anonymous auth endpoints (registration,
 * login, step-up), on top of the global IP limiter. Two token buckets — one keyed by
 * client IP, one by a keyed digest of the normalized identity candidate — so an
 * attacker can't dodge the identity limit by rotating IPs, nor the IP limit by
 * rotating names. Both keys are consumed on every attempt (valid, duplicate, or
 * success), so brute-forcing distinct usernames from one host still exhausts the
 * IP bucket.
 *
 * The identity key is HMAC'd with the server secret when available so raw
 * usernames/emails never appear in limiter memory or logs.
 */
import { createHmac } from "node:crypto";
import { createRateLimiter } from "@flowwright/control-plane";

// Conservative constants; not admin-configurable yet.
export const REGISTRATION_LIMIT = 5;
export const REGISTRATION_WINDOW_MS = 15 * 60 * 1000;
// Login is more permissive than registration: legitimate users mistype
// passwords, and the identity bucket alone must not let a third party lock a
// victim's account name out too cheaply.
export const LOGIN_LIMIT = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export interface RegistrationLimiter {
  /** Consume one token from both the IP and identity buckets. Returns false when
   * either is exhausted (the caller responds `429` without revealing which key). */
  check(ip: string, identity: string): boolean;
}

export function createRegistrationLimiter(
  secretKey?: string | Uint8Array,
  opts: { limit: number; windowMs: number } = { limit: REGISTRATION_LIMIT, windowMs: REGISTRATION_WINDOW_MS },
): RegistrationLimiter {
  const byIp = createRateLimiter({ limit: opts.limit, windowMs: opts.windowMs });
  const byIdentity = createRateLimiter({ limit: opts.limit, windowMs: opts.windowMs });
  const identityKey = (identity: string): string =>
    secretKey !== undefined ? createHmac("sha256", secretKey).update(identity).digest("hex") : identity;
  return {
    check(ip, identity) {
      // Consume from both unconditionally so neither bucket can be bypassed.
      const ipOk = byIp.check(ip).allowed;
      const idOk = byIdentity.check(identityKey(identity.trim().toLowerCase())).allowed;
      return ipOk && idOk;
    },
  };
}
