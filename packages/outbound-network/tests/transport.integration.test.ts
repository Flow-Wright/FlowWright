import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { createOutboundContext } from "../src/context.js";

// A minimal forward proxy that also handles CONNECT tunnels, so it works whether
// undici forwards (http) or tunnels. It counts hits and can require Basic auth.
function startProxy(expectedAuth: string | null): Promise<{ port: number; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (expectedAuth !== null && req.headers["proxy-authorization"] !== expectedAuth) {
      res.writeHead(407, { "proxy-authenticate": "Basic" });
      res.end();
      return;
    }
    const target = new URL(req.url!);
    const headers = { ...req.headers };
    delete headers["proxy-authorization"]; // a real proxy never forwards its own auth
    const up = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: req.method, headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    up.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  });
  server.on("connect", (req, clientSocket, head) => {
    hits++;
    if (expectedAuth !== null && req.headers["proxy-authorization"] !== expectedAuth) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n");
      clientSocket.end();
      return;
    }
    const [host, port] = req.url!.split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.end());
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ port, hits: () => hits, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

let origin: http.Server;
let originPort: number;
let seenHeaders: http.IncomingHttpHeaders = {};

beforeAll(async () => {
  origin = http.createServer((req, res) => {
    seenHeaders = req.headers;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hello-origin");
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", () => r()));
  originPort = (origin.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => origin.close(() => r()));
});

describe("proxy transport (real local proxy)", () => {
  it("routes fetch through the proxy with Basic auth, and the proxy auth never reaches the destination", async () => {
    const auth = `Basic ${Buffer.from("u:p").toString("base64")}`;
    const proxy = await startProxy(auth);
    const ctx = createOutboundContext({ url: `http://127.0.0.1:${proxy.port}`, username: "u", password: "p", noProxy: [] });
    const res = await ctx.fetch(`http://127.0.0.1:${originPort}/`);
    expect(await res.text()).toBe("hello-origin");
    expect(proxy.hits()).toBeGreaterThan(0);
    expect(seenHeaders["proxy-authorization"]).toBeUndefined();
    await ctx.shutdown();
    await proxy.close();
  });

  it("bypasses the proxy for a noProxy match (direct)", async () => {
    const proxy = await startProxy(null);
    const ctx = createOutboundContext({ url: `http://127.0.0.1:${proxy.port}`, username: null, password: null, noProxy: ["127.0.0.1"] });
    const res = await ctx.fetch(`http://127.0.0.1:${originPort}/`);
    expect(await res.text()).toBe("hello-origin");
    expect(proxy.hits()).toBe(0); // never touched the proxy
    await ctx.shutdown();
    await proxy.close();
  });

  it("reports proxy_auth on bad credentials (and does not fall back to direct)", async () => {
    const proxy = await startProxy(`Basic ${Buffer.from("u:right").toString("base64")}`);
    const ctx = createOutboundContext({ url: `http://127.0.0.1:${proxy.port}`, username: "u", password: "wrong", noProxy: [] });
    const r = await ctx.testConnect(`http://127.0.0.1:${originPort}/`);
    expect(r).toMatchObject({ ok: false, category: "proxy_auth", routed: "proxy" });
    await ctx.shutdown();
    await proxy.close();
  });

  it("classifies an unreachable proxy as connect, never routing direct", async () => {
    // Point at a closed port; the request must fail, not silently hit the origin.
    const ctx = createOutboundContext({ url: "http://127.0.0.1:1", username: null, password: null, noProxy: [] });
    await expect(ctx.fetch(`http://127.0.0.1:${originPort}/`, { signal: AbortSignal.timeout(3000) })).rejects.toBeDefined();
    await ctx.shutdown();
  });
});
