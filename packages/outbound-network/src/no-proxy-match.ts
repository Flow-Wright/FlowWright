/**
 * Deterministic bypass matcher. Given a *normalized* `noProxy` list (as
 * produced by api-contract's `normalizeNoProxy`) and a destination URL, decide
 * whether the destination is bypassed (direct) or must go through the proxy.
 *
 * Matching is evaluated against the URL before proxy selection and never performs
 * a DNS lookup: a CIDR rule only matches a literal IP destination. This is the one
 * place every transport (fetch, SDK agent, Git) consults, so the direct-vs-proxied
 * decision is identical across all of them.
 */
import { isIP } from "node:net";

function defaultPort(protocol: string): string {
  if (protocol === "http:") return "80";
  if (protocol === "https:") return "443";
  return "";
}

function ipv4ToInt(ip: string): bigint {
  return ip.split(".").reduce((acc, oct) => (acc << 8n) + BigInt(Number(oct)), 0n);
}

/** Expand an IPv6 (possibly `::`-compressed) to a 128-bit BigInt, or null if invalid. */
function ipv6ToInt(ip: string): bigint | null {
  let head = ip;
  let tail = "";
  const dbl = ip.indexOf("::");
  if (dbl !== -1) {
    head = ip.slice(0, dbl);
    tail = ip.slice(dbl + 2);
  }
  const headParts = head === "" ? [] : head.split(":");
  const tailParts = tail === "" ? [] : tail.split(":");
  if (dbl === -1 && headParts.length !== 8) return null;
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 0) return null;
  const parts = [...headParts, ...Array(dbl === -1 ? 0 : missing).fill("0"), ...tailParts];
  if (parts.length !== 8) return null;
  let acc = 0n;
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
    acc = (acc << 16n) + BigInt(parseInt(p, 16));
  }
  return acc;
}

function ipToInt(ip: string, family: 4 | 6): bigint | null {
  return family === 4 ? ipv4ToInt(ip) : ipv6ToInt(ip);
}

/** Whether a literal IP destination falls inside a `ip/prefix` CIDR. */
function ipInCidr(hostIp: string, hostFamily: 4 | 6, cidr: string): boolean {
  const slash = cidr.lastIndexOf("/");
  const net = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  const netFamily = isIP(net);
  if (netFamily !== hostFamily) return false;
  const bits = hostFamily === 4 ? 32 : 128;
  const hostInt = ipToInt(hostIp, hostFamily);
  const netInt = ipToInt(net, hostFamily);
  if (hostInt === null || netInt === null) return false;
  if (prefix < 0 || prefix > bits) return false;
  const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
  return (hostInt & mask) === (netInt & mask);
}

/** True when `destination` should bypass the proxy (connect directly). */
export function matchesNoProxy(noProxy: readonly string[], destination: string | URL): boolean {
  let url: URL;
  try {
    url = typeof destination === "string" ? new URL(destination) : destination;
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = url.port !== "" ? url.port : defaultPort(url.protocol);
  const hostFamily = isIP(host);

  for (const entry of noProxy) {
    if (entry === "*") return true;

    // CIDR — only matches a literal IP destination (never a DNS lookup).
    if (entry.includes("/")) {
      if (hostFamily !== 0 && ipInCidr(host, hostFamily as 4 | 6, entry)) return true;
      continue;
    }

    // Exact IP literal.
    if (isIP(entry) !== 0) {
      if (host === entry.toLowerCase()) return true;
      continue;
    }

    // Domain suffix: `.example.com` matches the apex and any subdomain.
    if (entry.startsWith(".")) {
      if (host === entry.slice(1) || host.endsWith(entry)) return true;
      continue;
    }

    // host:port — exact hostname and port.
    if (entry.includes(":")) {
      const idx = entry.lastIndexOf(":");
      if (host === entry.slice(0, idx) && port === entry.slice(idx + 1)) return true;
      continue;
    }

    // Exact hostname.
    if (host === entry) return true;
  }
  return false;
}
