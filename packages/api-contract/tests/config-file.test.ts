import { describe, it, expect } from "vitest";
import { operationalToUpdateConfig, parseServerConfigFile, parseWorkerConfigFile } from "../src/config-file.js";

describe("parseServerConfigFile", () => {
  it("accepts a full, valid file with secret indirection", () => {
    const r = parseServerConfigFile({
      infra: { port: 4317 },
      security: { authMode: "required", secretKey: { fromEnv: "FW_SECRET_KEY" }, webhookSecret: { fromFile: "/run/wh" } },
      operational: { logLevel: "debug", concurrency: 4, rateLimit: { limit: 600, windowMs: 60000 }, retention: { keepPerProject: 50 } },
      resources: { prune: true, projects: [{ name: "web", repo: "github.com/a/b", secrets: { NPM_TOKEN: { fromEnv: "T" } } }], users: [{ name: "ezequiel", role: "admin" }] },
    });
    expect(r.ok).toBe(true);
  });

  it("accepts an empty / partial file", () => {
    expect(parseServerConfigFile({}).ok).toBe(true);
    expect(parseServerConfigFile({ operational: { logLevel: "info" } }).ok).toBe(true);
  });

  it("rejects a literal secret string (must be an indirection)", () => {
    const r = parseServerConfigFile({ security: { secretKey: "deadbeef" } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error).toContain("secretKey");
  });

  it("rejects an unknown role", () => {
    expect(parseServerConfigFile({ resources: { users: [{ name: "x", role: "superadmin" }] } }).ok).toBe(false);
  });

  it("accepts a service-account user (kind)", () => {
    expect(parseServerConfigFile({ resources: { users: [{ name: "ci", role: "member", kind: "service" }] } }).ok).toBe(true);
    expect(parseServerConfigFile({ resources: { users: [{ name: "ci", kind: "robot" }] } }).ok).toBe(false);
  });

  it("rejects a non-object document", () => {
    expect(parseServerConfigFile("nope").ok).toBe(false);
    expect(parseServerConfigFile(null).ok).toBe(false);
  });

  it("accepts rateLimit: off", () => {
    expect(parseServerConfigFile({ operational: { rateLimit: "off" } }).ok).toBe(true);
  });

  it("does not treat source-control provider apps as config-as-code (admin-UI-managed)", () => {
    // Provider app registration moved out of the config file into the admin-managed,
    // DB-backed resource; a stray `security.sourceControl` block is simply ignored
    // (stripped) — it is never read to build the provider registry.
    const r = parseServerConfigFile({ security: { sourceControl: { github: { appId: "1" } } } });
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.value.security as Record<string, unknown> | undefined)?.["sourceControl"]).toBeUndefined();
  });
});

describe("operationalToUpdateConfig", () => {
  it("coerces rateLimit 'off' to null and passes the rest through", () => {
    expect(operationalToUpdateConfig({ rateLimit: "off", logLevel: "warn", concurrency: 2 })).toEqual({ rateLimit: null, logLevel: "warn", concurrency: 2 });
  });
  it("omits undeclared keys", () => {
    expect(operationalToUpdateConfig({ logLevel: "info" })).toEqual({ logLevel: "info" });
  });
});

describe("parseWorkerConfigFile", () => {
  it("accepts labels, concurrency, inline policy", () => {
    expect(parseWorkerConfigFile({ concurrency: 4, labels: ["docker"], logLevel: "info", policy: { maxStages: 10 } }).ok).toBe(true);
  });
});
