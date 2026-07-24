import { describe, it, expect } from "vitest";
import { createOutboundContext } from "../src/context.js";

const PROXY = { url: "http://proxy.internal:3128", username: "wu", password: "wp", noProxy: [".internal", "10.0.0.0/8"] };

describe("direct context (no proxy)", () => {
  const ctx = createOutboundContext(null);
  it("is a passthrough", () => {
    expect(ctx.enabled).toBe(false);
    expect(ctx.fetch).toBe(globalThis.fetch);
    expect(ctx.nodeAgents("https://x.example")).toBeUndefined();
    expect(ctx.gitProxyEnv("https://github.com/a/b")).toEqual({});
    expect(ctx.redactionSecrets).toEqual([]);
  });
});

describe("proxy context git env + node agents + redaction", () => {
  const ctx = createOutboundContext(PROXY);

  it("emits credential-bearing git env for a proxied repo, empty for a bypassed one", () => {
    const env = ctx.gitProxyEnv("https://github.com/a/b");
    expect(env.https_proxy).toContain("wu:wp@proxy.internal:3128");
    expect(env.http_proxy).toContain("wu:wp@proxy.internal:3128");
    expect(env.no_proxy).toBe(".internal,10.0.0.0/8");
    // Bypassed hosts get no proxy env.
    expect(ctx.gitProxyEnv("https://svc.internal/x")).toEqual({});
    expect(ctx.gitProxyEnv("https://10.1.2.3/x")).toEqual({});
  });

  it("returns node agents for a proxied destination, none for a bypassed one", () => {
    expect(ctx.nodeAgents("https://github.com")).toBeDefined();
    expect(ctx.nodeAgents("https://svc.internal")).toBeUndefined();
  });

  it("exposes the password, its encoding, and the credential URL as redaction inputs", () => {
    expect(ctx.redactionSecrets).toContain("wp");
    expect(ctx.redactionSecrets.some((s) => s.includes("wu:wp") || s.includes(Buffer.from("wu:wp").toString("base64")))).toBe(true);
  });
});
