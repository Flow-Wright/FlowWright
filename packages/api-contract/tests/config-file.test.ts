import { describe, it, expect } from "vitest";
import { operationalToUpdateConfig, parsePolicy, parseServerConfigFile, parseWorkerConfigFile } from "../src/config-file.js";

describe("parseServerConfigFile", () => {
  it("accepts a full, valid file with secret indirection", () => {
    const r = parseServerConfigFile({
      infra: { port: 4317 },
      security: { authMode: "required", secretKey: { fromEnv: "FW_SECRET_KEY" }, webhookSecret: { fromFile: "/run/wh" } },
      operational: { logLevel: "debug", concurrency: 4, rateLimit: { limit: 600, windowMs: 60000 }, retention: { keepPerProject: 50 } },
      resources: { prune: true, projects: [{ name: "web", repo: "github.com/a/b" }], users: [{ name: "ezequiel", role: "admin" }] },
    });
    expect(r.ok).toBe(true);
  });

  it("rejects per-project secrets, which the file has never supported", () => {
    // This fixture used to carry `secrets` and pass: ProjectSpecSchema has no such
    // field, so it was silently dropped and nobody noticed. Project credentials are
    // created through the API, not declared here.
    const r = parseServerConfigFile({ resources: { projects: [{ name: "web", repo: "github.com/a/b", secrets: { NPM_TOKEN: { fromEnv: "T" } } }] } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error).toContain("resources.projects.0.secrets");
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

  it("rejects source-control provider apps, which are admin-UI-managed not config-as-code", () => {
    // Provider app registration moved out of the config file into the admin-managed,
    // DB-backed resource. This used to be accepted and silently stripped, which meant
    // an operator migrating an old file got no provider registry and no error.
    const r = parseServerConfigFile({ security: { sourceControl: { github: { appId: "1" } } } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error).toContain("security.sourceControl");
  });

  it("rejects an unknown root key", () => {
    const r = parseServerConfigFile({ secuirty: { authMode: "required" } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error).toContain("secuirty");
  });

  it("rejects an unknown key nested several levels down, naming its path", () => {
    const r = parseServerConfigFile({ operational: { retention: { maxAgeDay: 30 } } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error).toContain("operational.retention.maxAgeDay");
  });

  it("reports every typo at once, not just the first", () => {
    const r = parseServerConfigFile({ infra: { prot: 4317 }, operational: { logLevl: "debug" } });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.error).toContain("infra.prot");
      expect(r.error.error).toContain("operational.logLevl");
    }
  });

  it("does not mistake schema defaults for dropped keys", () => {
    // notifications.email adds port/tls/timeoutMs/maxAttempts on output. The typo
    // detector walks input→output, so added keys must stay invisible to it.
    const r = parseServerConfigFile({
      notifications: { email: { host: "smtp.example.com", from: "ci@example.com", externalBaseUrl: "https://ci.example.com" } },
    });
    expect(r.ok).toBe(true);
  });

  it("leaves free-form record values alone", () => {
    expect(parseServerConfigFile({ scheduling: { poolQuotas: { gpu: 2 } } }).ok).toBe(true);
  });

  it("rejects credentialProviders on the server — the worker resolves credentials", () => {
    const r = parseServerConfigFile({ security: { credentialProviders: { vault: { address: "https://v", token: { fromEnv: "T" }, mount: "kv" } } } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error).toContain("credentialProviders");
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
    expect(parseWorkerConfigFile({ concurrency: 4, labels: ["docker"], logLevel: "info", policy: { forbidShell: true } }).ok).toBe(true);
  });

  it("accepts credentialProviders — this is where credentials are resolved", () => {
    expect(parseWorkerConfigFile({ credentialProviders: { vault: { address: "https://v", token: { fromEnv: "T" }, mount: "kv" } } }).ok).toBe(true);
  });

  it("keeps the inline policy block free-form, so the worker can report the real rule name", () => {
    // `policy` is a record in the file schema; PolicySchema is what rejects a bad
    // rule, at worker boot, where the error can name the policy file.
    expect(parseWorkerConfigFile({ policy: { maxStages: 10 } }).ok).toBe(true);
  });
});

describe("parsePolicy", () => {
  it("accepts every rule the engine enforces", () => {
    const r = parsePolicy({
      requireStages: ["test"],
      forbidStages: ["deploy"],
      forbidCommands: ["curl"],
      forbidShell: true,
      allowedContainers: ["node:24"],
      requireDigestPinnedImages: true,
      allowedLabels: ["linux"],
      allowedCapabilities: ["docker"],
      requireLabels: ["linux"],
      requireDockerForContainers: true,
      productionLabels: ["prod"],
      productionBranches: ["main"],
      productionTags: ["v*"],
    });
    expect(r.ok).toBe(true);
  });

  it("rejects a misspelled rule instead of enforcing nothing", () => {
    const r = parsePolicy({ forbidCommand: ["rm -rf"] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error).toContain("forbidCommand");
  });

  it("rejects a rule of the wrong type", () => {
    expect(parsePolicy({ forbidShell: "yes" }).ok).toBe(false);
  });

  it("accepts an empty policy", () => {
    expect(parsePolicy({}).ok).toBe(true);
  });
});
