/**
 * The effective outbound transport. Built once per process from a
 * resolved proxy config (or null for direct), then injected into every
 * FlowWright-owned HTTP client. It NEVER replaces Node's global dispatcher —
 * loaded pipeline definitions and unrelated embedded code share the process, so
 * the proxy is applied per-request/per-client only.
 *
 * Three transport shapes cover every consumer:
 * - `fetch` — proxy-aware, per-request bypass (GitHub, GitLab, Vault).
 * - `nodeAgents(destination)` — node http/https agents for SDKs on `node:https`
 *   (the AWS S3 SDK). `undefined` = direct route (bypass match or no proxy).
 * - `gitProxyEnv(repoUrl)` — ephemeral env for a clone/fetch child (never the
 *   daemon's global env, never argv).
 */
import type { Agent as HttpAgent } from "node:http";
import type { Agent as HttpsAgent } from "node:https";
import net from "node:net";
import tls from "node:tls";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";
import { matchesNoProxy } from "./no-proxy-match.js";

/** A fully-resolved proxy: the password is plaintext (already decrypted). */
export interface ResolvedProxy {
  /** Canonical origin, e.g. `https://proxy.corp.example:8443`. */
  url: string;
  username: string | null;
  /** Plaintext — held only in memory, never logged or serialized. */
  password: string | null;
  /** Normalized bypass entries (from api-contract `normalizeNoProxy`). */
  noProxy: string[];
}

export type OutboundFailureCategory =
  | "dns"
  | "connect"
  | "proxy_auth"
  | "tls"
  | "timeout"
  | "destination_status"
  | "other";

export interface OutboundTestResult {
  ok: boolean;
  category: OutboundFailureCategory | null;
  routed: "proxy" | "bypass";
}

export interface OutboundContext {
  /** True when a proxy is configured (enabled). */
  readonly enabled: boolean;
  /** Proxy-aware fetch. Direct context → the global fetch. */
  readonly fetch: typeof fetch;
  /** Node http/https agents for a destination, or `undefined` for a direct route. */
  nodeAgents(destination: string): { httpAgent: HttpAgent; httpsAgent: HttpsAgent } | undefined;
  /** Ephemeral Git proxy env for a clone/fetch of `repoUrl`; `{}` when direct. */
  gitProxyEnv(repoUrl: string): Record<string, string>;
  /** Map a thrown transport error to a stable category. */
  classifyError(err: unknown): OutboundFailureCategory;
  /** Isolated connection probe for the admin test route. */
  testConnect(destination: string, timeoutMs?: number): Promise<OutboundTestResult>;
  /** Known secret strings (Basic token, encoded password, credential URL) the
   * host registers with the log redactor so they can never surface. */
  readonly redactionSecrets: string[];
  /** Destroy pooled sockets/agents during graceful shutdown. */
  shutdown(): Promise<void>;
}

function toUrl(input: string | URL | Request): URL {
  if (typeof input === "string") return new URL(input);
  if (input instanceof URL) return input;
  return new URL(input.url);
}

function classify(err: unknown): OutboundFailureCategory {
  const e = err as { code?: string; name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = e?.cause?.code ?? e?.code;
  const msg = `${e?.message ?? ""} ${e?.cause?.message ?? ""}`;
  if (/\b407\b/.test(msg)) return "proxy_auth";
  if (e?.name === "AbortError" || e?.name === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "ETIMEDOUT") return "timeout";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "UND_ERR_SOCKET") return "connect";
  if (typeof code === "string" && (code.startsWith("ERR_TLS") || code.startsWith("ERR_SSL") || code.includes("CERT") || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "DEPTH_ZERO_SELF_SIGNED_CERT")) return "tls";
  return "other";
}

/** `Basic <base64(user:pass)>`, or null when either half is missing. */
function basicToken(username: string | null, password: string | null): string | null {
  if (username === null || username === "" || password === null || password === "") return null;
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

/** The proxy origin with credentials embedded (for node agents + Git env). */
function proxyUrlWithCreds(proxy: ResolvedProxy): string {
  const u = new URL(proxy.url);
  if (proxy.username !== null && proxy.username !== "") {
    u.username = proxy.username;
    if (proxy.password !== null) u.password = proxy.password;
  }
  return u.href;
}

/**
 * Deterministic proxy probe for the admin test route: open a raw socket to the
 * proxy and issue a CONNECT to the destination, reading the HTTP status line.
 * This yields a stable category (undici wraps a 407 CONNECT as an opaque
 * "cancelled" error, so we don't rely on it here). Never falls back to direct.
 */
function connectProbe(proxy: ResolvedProxy, destination: string, timeoutMs: number): Promise<OutboundTestResult> {
  return new Promise((resolve) => {
    let dest: URL;
    let proxyUrl: URL;
    try {
      dest = new URL(destination);
      proxyUrl = new URL(proxy.url);
    } catch {
      resolve({ ok: false, category: "other", routed: "proxy" });
      return;
    }
    const destPort = dest.port !== "" ? dest.port : dest.protocol === "http:" ? "80" : "443";
    const proxyPort = Number(proxyUrl.port !== "" ? proxyUrl.port : proxyUrl.protocol === "http:" ? "80" : "443");
    const token = basicToken(proxy.username, proxy.password);
    const host = dest.hostname.replace(/^\[|\]$/g, "");
    const req =
      `CONNECT ${host}:${destPort} HTTP/1.1\r\nHost: ${host}:${destPort}\r\n` +
      (token !== null ? `Proxy-Authorization: ${token}\r\n` : "") +
      "\r\n";

    const onSocket = (socket: net.Socket): void => {
      let buf = "";
      let settled = false;
      const done = (r: OutboundTestResult): void => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(r);
      };
      socket.setTimeout(timeoutMs, () => done({ ok: false, category: "timeout", routed: "proxy" }));
      socket.on("error", (err) => done({ ok: false, category: classify(err), routed: "proxy" }));
      socket.on("data", (chunk) => {
        buf += chunk.toString("latin1");
        if (!buf.includes("\r\n")) return;
        const status = Number(buf.split(" ")[1]);
        if (status === 200) done({ ok: true, category: null, routed: "proxy" });
        else if (status === 407) done({ ok: false, category: "proxy_auth", routed: "proxy" });
        else done({ ok: false, category: "connect", routed: "proxy" });
      });
      socket.write(req);
    };

    if (proxyUrl.protocol === "https:") {
      const s = tls.connect({ host: proxyUrl.hostname, port: proxyPort, servername: proxyUrl.hostname }, () => onSocket(s));
      s.on("error", (err) => resolve({ ok: false, category: classify(err), routed: "proxy" }));
    } else {
      const s = net.connect(proxyPort, proxyUrl.hostname, () => onSocket(s));
      s.on("error", (err) => resolve({ ok: false, category: classify(err), routed: "proxy" }));
    }
  });
}

async function probe(fetchImpl: typeof fetch, destination: string, routed: "proxy" | "bypass", timeoutMs: number): Promise<OutboundTestResult> {
  try {
    const res = await fetchImpl(destination, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) });
    // Release the socket back to the pool.
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    if (res.status === 407) return { ok: false, category: "proxy_auth", routed };
    return { ok: true, category: null, routed };
  } catch (err) {
    return { ok: false, category: classify(err), routed };
  }
}

/** A direct (no-proxy) transport — the default for ordinary installations. */
function directContext(): OutboundContext {
  return {
    enabled: false,
    fetch: globalThis.fetch,
    nodeAgents: () => undefined,
    gitProxyEnv: () => ({}),
    classifyError: classify,
    testConnect: (destination, timeoutMs = 5000) => probe(globalThis.fetch, destination, "bypass", timeoutMs),
    redactionSecrets: [],
    shutdown: async () => {},
  };
}

/** Optional hooks for the effective transport. `onResult` counts each fetch. */
export interface OutboundContextOptions {
  onResult?: (route: "proxy" | "direct", ok: boolean, category: OutboundFailureCategory | null) => void;
}

/**
 * Build the effective outbound transport. `null` → a direct context (unchanged
 * behavior for installations without a proxy).
 */
export function createOutboundContext(proxy: ResolvedProxy | null, opts: OutboundContextOptions = {}): OutboundContext {
  if (proxy === null) return directContext();
  const { onResult } = opts;

  const token = basicToken(proxy.username, proxy.password);
  const credUrl = proxyUrlWithCreds(proxy);
  const noProxy = proxy.noProxy;

  const proxyDispatcher = new ProxyAgent({ uri: proxy.url, ...(token !== null ? { token } : {}) });
  const directDispatcher = new Agent();

  const proxyFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const bypass = matchesNoProxy(noProxy, toUrl(input));
    const route = bypass ? "direct" : "proxy";
    const dispatcher = bypass ? directDispatcher : proxyDispatcher;
    const p = undiciFetch(input as Parameters<typeof undiciFetch>[0], { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher });
    if (onResult === undefined) return p;
    return p.then(
      (res) => { onResult(route, true, null); return res; },
      (err) => { onResult(route, false, classify(err)); throw err; },
    );
  }) as unknown as typeof fetch;

  // Node agents point at the proxy regardless of destination host, so build once.
  const httpAgent = new HttpProxyAgent(credUrl) as unknown as HttpAgent;
  const httpsAgent = new HttpsProxyAgent(credUrl) as unknown as HttpsAgent;

  const redactionSecrets = [proxy.password, proxy.password !== null ? encodeURIComponent(proxy.password) : null, token, credUrl]
    .filter((s): s is string => s !== null && s !== "");

  return {
    enabled: true,
    fetch: proxyFetch,
    nodeAgents: (destination) => (matchesNoProxy(noProxy, destination) ? undefined : { httpAgent, httpsAgent }),
    gitProxyEnv: (repoUrl) => {
      if (matchesNoProxy(noProxy, repoUrl)) return {};
      return {
        http_proxy: credUrl,
        https_proxy: credUrl,
        ...(noProxy.length > 0 ? { no_proxy: noProxy.join(",") } : {}),
      };
    },
    classifyError: classify,
    testConnect: (destination, timeoutMs = 5000) =>
      matchesNoProxy(noProxy, destination)
        ? probe(globalThis.fetch, destination, "bypass", timeoutMs)
        : connectProbe(proxy, destination, timeoutMs),
    redactionSecrets,
    shutdown: async () => {
      await proxyDispatcher.close().catch(() => {});
      await directDispatcher.close().catch(() => {});
      (httpAgent as unknown as { destroy?: () => void }).destroy?.();
      (httpsAgent as unknown as { destroy?: () => void }).destroy?.();
    },
  };
}
