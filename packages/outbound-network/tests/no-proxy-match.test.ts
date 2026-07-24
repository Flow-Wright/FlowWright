import { describe, it, expect } from "vitest";
import { matchesNoProxy } from "../src/no-proxy-match.js";

describe("matchesNoProxy", () => {
  it("bypasses everything with *", () => {
    expect(matchesNoProxy(["*"], "https://anything.example")).toBe(true);
  });

  it("matches exact hostnames case-insensitively, proxies others", () => {
    expect(matchesNoProxy(["service.example.com"], "https://Service.Example.com/x")).toBe(true);
    expect(matchesNoProxy(["service.example.com"], "https://other.example.com")).toBe(false);
  });

  it("matches domain suffix incl. the apex and subdomains", () => {
    expect(matchesNoProxy([".example.com"], "https://a.b.example.com")).toBe(true);
    expect(matchesNoProxy([".example.com"], "https://example.com")).toBe(true);
    expect(matchesNoProxy([".example.com"], "https://notexample.com")).toBe(false);
  });

  it("matches host:port only on the right port", () => {
    expect(matchesNoProxy(["vault.internal:8200"], "https://vault.internal:8200")).toBe(true);
    expect(matchesNoProxy(["vault.internal:8200"], "https://vault.internal:9000")).toBe(false);
  });

  it("normalizes default ports for host:port entries", () => {
    expect(matchesNoProxy(["h.example:443"], "https://h.example")).toBe(true);
    expect(matchesNoProxy(["h.example:80"], "http://h.example")).toBe(true);
    expect(matchesNoProxy(["h.example:443"], "http://h.example")).toBe(false);
  });

  it("matches exact IPv4 and IPv4 CIDR without DNS", () => {
    expect(matchesNoProxy(["10.0.0.8"], "https://10.0.0.8")).toBe(true);
    expect(matchesNoProxy(["10.0.0.0/8"], "https://10.1.2.3")).toBe(true);
    expect(matchesNoProxy(["10.0.0.0/8"], "https://11.1.2.3")).toBe(false);
    // A CIDR never matches a DNS name (no lookup).
    expect(matchesNoProxy(["10.0.0.0/8"], "https://host.example")).toBe(false);
  });

  it("matches IPv6 CIDR", () => {
    expect(matchesNoProxy(["2001:db8::/32"], "https://[2001:db8:1234::1]")).toBe(true);
    expect(matchesNoProxy(["2001:db8::/32"], "https://[2001:dead::1]")).toBe(false);
  });

  it("proxies when nothing matches", () => {
    expect(matchesNoProxy([".corp.example", "10.0.0.0/8"], "https://github.com")).toBe(false);
  });
});
