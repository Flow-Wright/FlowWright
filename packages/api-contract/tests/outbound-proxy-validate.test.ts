import { describe, it, expect } from "vitest";
import { normalizeNoProxy, parseProxyUrl } from "../src/outbound-proxy-validate.js";
import { parseUpdateOutboundProxyConfigRequest } from "../src/requests.js";

describe("parseProxyUrl", () => {
  it("accepts http and https origins with and without a port", () => {
    expect(parseProxyUrl("https://proxy.corp.example:8443")).toMatchObject({ ok: true });
    const r = parseProxyUrl("http://regional-proxy.internal:3128");
    expect(r.ok && r.value.url).toBe("http://regional-proxy.internal:3128");
    expect(r.ok && r.value.port).toBe(3128);
  });

  it("canonicalizes by dropping a trailing slash", () => {
    const r = parseProxyUrl("https://proxy.example/");
    expect(r.ok && r.value.url).toBe("https://proxy.example");
  });

  it("rejects credentials, wrong scheme, path, query, and fragment", () => {
    for (const bad of [
      "https://user:pass@proxy.example",
      "ftp://proxy.example",
      "socks5://proxy.example",
      "https://proxy.example/path",
      "https://proxy.example?x=1",
      "https://proxy.example#f",
      "not a url",
    ]) {
      expect(parseProxyUrl(bad).ok, bad).toBe(false);
    }
  });
});

describe("normalizeNoProxy", () => {
  it("accepts every documented form and canonicalizes case", () => {
    const r = normalizeNoProxy([
      "Service.Example.com",
      ".example.com",
      "*.example.com",
      "service.example.com:9",
      "10.0.0.8",
      "10.0.0.0/8",
      "2001:db8::/32",
      "*",
    ]);
    // `*.example.com` normalizes to `.example.com`, which dedupes against the
    // explicit `.example.com` entry.
    expect(r.ok && r.value).toEqual([
      "service.example.com",
      ".example.com",
      "service.example.com:9",
      "10.0.0.8",
      "10.0.0.0/8",
      "2001:db8::/32",
      "*",
    ]);
  });

  it("trims blanks and dedupes", () => {
    const r = normalizeNoProxy(["  a.com ", "", "a.com"]);
    expect(r.ok && r.value).toEqual(["a.com"]);
  });

  it("rejects schemes, paths, creds, and misplaced wildcards", () => {
    for (const bad of ["http://a.com", "a.com/x", "u@a.com", "a.*.com", "*a.com", "a.com:99999", "10.0.0.0/40"]) {
      expect(normalizeNoProxy([bad]).ok, bad).toBe(false);
    }
  });
});

describe("parseUpdateOutboundProxyConfigRequest", () => {
  it("rejects password + clearPassword together", () => {
    const r = parseUpdateOutboundProxyConfigRequest({ password: "x", clearPassword: true });
    expect(r.ok).toBe(false);
  });

  it("normalizes url and noProxy and treats empty username as clear", () => {
    const r = parseUpdateOutboundProxyConfigRequest({ url: "https://p.example/", username: "", noProxy: ["A.com"] });
    expect(r.ok && r.value.url).toBe("https://p.example");
    expect(r.ok && r.value.username).toBe(null);
    expect(r.ok && r.value.noProxy).toEqual(["a.com"]);
  });
});
