/**
 * Shared validation/normalization for the outbound-proxy config. Used by
 * the admin request parser, the server/worker config-file schemas, and the worker
 * override — one place so every entry point makes the same accept/reject decision.
 *
 * Scope: validate and canonicalize only. The deterministic bypass *matcher* that
 * consumes a normalized `noProxy` list lives in the shared transport package.
 */
import { fail, ok, type Result } from "./errors.js";

// api-contract is browser-safe (no node:* imports), so IP validation is by regex
// rather than node:net. Shape validation only — the bypass matcher does
// canonical IP/CIDR parsing.
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6 =
  /^(([0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|([0-9a-f]{1,4}:){1,7}:|([0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}|([0-9a-f]{1,4}:){1,5}(:[0-9a-f]{1,4}){1,2}|([0-9a-f]{1,4}:){1,4}(:[0-9a-f]{1,4}){1,3}|([0-9a-f]{1,4}:){1,3}(:[0-9a-f]{1,4}){1,4}|([0-9a-f]{1,4}:){1,2}(:[0-9a-f]{1,4}){1,5}|[0-9a-f]{1,4}:((:[0-9a-f]{1,4}){1,6})|:((:[0-9a-f]{1,4}){1,7}|:))$/i;

/** 4, 6, or 0 like node:net's isIP — pure so it runs in the browser bundle too. */
function isIP(s: string): 0 | 4 | 6 {
  if (IPV4.test(s)) return 4;
  if (IPV6.test(s)) return 6;
  return 0;
}

/** A validated proxy origin: no credentials, path, query, or fragment. */
export interface ParsedProxyUrl {
  /** Canonical origin, e.g. `https://proxy.corp.example:8443` (no trailing slash). */
  url: string;
  protocol: "http" | "https";
  host: string;
  port: number | null;
}

/**
 * Accept an absolute `http:`/`https:` proxy origin with a hostname and optional
 * port. Reject embedded user info, a path other than `/`, query strings, and
 * fragments — anything that could smuggle credentials or a non-origin target.
 */
export function parseProxyUrl(raw: string): Result<ParsedProxyUrl> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return fail("proxy url must be an absolute http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return fail("proxy url must use http or https");
  if (u.hostname === "") return fail("proxy url must have a hostname");
  if (u.username !== "" || u.password !== "") return fail("proxy url must not contain credentials");
  if (u.pathname !== "/" && u.pathname !== "") return fail("proxy url must not contain a path");
  if (u.search !== "") return fail("proxy url must not contain a query string");
  if (u.hash !== "") return fail("proxy url must not contain a fragment");
  const protocol = u.protocol === "http:" ? "http" : "https";
  return ok({
    url: `${u.protocol}//${u.host}`,
    protocol,
    host: u.host,
    port: u.port === "" ? null : Number(u.port),
  });
}

/** Sanitized `host[:port]` for audit/diagnostics — never the scheme or creds. */
export function proxyOrigin(parsed: ParsedProxyUrl): string {
  return parsed.host;
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function isHostname(s: string): boolean {
  return s !== "" && HOSTNAME.test(s);
}

function validatePort(s: string): boolean {
  if (!/^[0-9]+$/.test(s)) return false;
  const n = Number(s);
  return n >= 1 && n <= 65535;
}

/** Validate + canonicalize one `noProxy` entry, or fail. */
function normalizeEntry(raw: string): Result<string> {
  const e = raw.trim();
  if (e === "*") return ok("*");
  if (e.includes("://")) return fail(`noProxy entry must not include a scheme: ${raw}`);
  if (e.includes("@")) return fail(`noProxy entry must not include credentials: ${raw}`);

  // CIDR: <ip>/<prefix>
  if (e.includes("/")) {
    const slash = e.indexOf("/");
    if (e.indexOf("/", slash + 1) !== -1) return fail(`invalid CIDR: ${raw}`);
    const ip = e.slice(0, slash);
    const prefixStr = e.slice(slash + 1);
    const fam = isIP(ip);
    if (fam === 0) return fail(`noProxy entry must not include a path: ${raw}`);
    if (!/^[0-9]+$/.test(prefixStr)) return fail(`invalid CIDR prefix: ${raw}`);
    const prefix = Number(prefixStr);
    if (prefix < 0 || prefix > (fam === 4 ? 32 : 128)) return fail(`invalid CIDR prefix: ${raw}`);
    return ok(`${ip.toLowerCase()}/${prefix}`);
  }

  // Wildcard: only `*.suffix`, normalized to `.suffix`.
  if (e.startsWith("*.")) {
    const suffix = e.slice(1); // ".suffix"
    if (!isHostname(suffix.slice(1))) return fail(`invalid wildcard host: ${raw}`);
    return ok(suffix.toLowerCase());
  }
  if (e.includes("*")) return fail(`misplaced wildcard: ${raw}`);

  // Bare IP literal (IPv4 or IPv6).
  if (isIP(e) !== 0) return ok(e.toLowerCase());

  // Domain suffix: `.example.com`.
  if (e.startsWith(".")) {
    if (!isHostname(e.slice(1))) return fail(`invalid host suffix: ${raw}`);
    return ok(e.toLowerCase());
  }

  // host:port (IPv6 literals were handled above by isIP).
  if (e.includes(":")) {
    const idx = e.lastIndexOf(":");
    const host = e.slice(0, idx);
    const port = e.slice(idx + 1);
    if (!validatePort(port)) return fail(`invalid port: ${raw}`);
    if (isIP(host) === 0 && !isHostname(host)) return fail(`invalid host: ${raw}`);
    return ok(`${host.toLowerCase()}:${port}`);
  }

  if (!isHostname(e)) return fail(`invalid noProxy entry: ${raw}`);
  return ok(e.toLowerCase());
}

/** Validate every entry, canonicalize, drop blanks, and dedupe (order-preserving). */
export function normalizeNoProxy(entries: readonly string[]): Result<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (raw.trim() === "") continue;
    const r = normalizeEntry(raw);
    if (!r.ok) return r;
    if (!seen.has(r.value)) {
      seen.add(r.value);
      out.push(r.value);
    }
  }
  return ok(out);
}
