import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { parseUpdateConfigRequest, operationalToUpdateConfig } from "@flowwright/api-contract";
import { hashToken } from "../src/auth.js";
import { loadServerConfigFile, resolveSecretRef } from "../src/config-loader.js";
import { applyFileOperationalConfig, applyOperationalConfig, effectiveEnforceTheme, effectiveExternalBaseUrl, effectiveLogLevel, effectiveOnboardingDismissed, effectiveTheme, serverConfigSources, updateServerConfig, type OperationalDefaults } from "../src/server-config.js";
import { reconcileResources } from "../src/config-reconcile.js";
import { silentLogger } from "../src/logger.js";
import type { ServiceContext } from "../src/services/index.js";

let dir: string;
let store: RunStore;
const DEFAULTS: OperationalDefaults = { logLevel: "info", concurrency: 2 };

function ctx(over: Partial<ServiceContext> = {}): ServiceContext {
  let n = 0;
  return { store, logsRoot: join(dir, "runs"), env: {}, genId: () => `r${++n}`, now: () => 1000, actor: "test", ...over };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-cac-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("loadServerConfigFile", () => {
  it("returns null when the file is absent (env-only mode)", () => {
    const r = loadServerConfigFile(join(dir, "nope.yaml"));
    expect(r).toMatchObject({ ok: true, value: null });
  });

  it("parses YAML and validates it", async () => {
    const path = join(dir, "flowwright.server.yaml");
    await writeFile(path, "infra:\n  port: 5000\noperational:\n  logLevel: debug\n");
    const r = loadServerConfigFile(path);
    expect(r.ok).toBe(true);
    if (r.ok && r.value) expect(r.value.infra?.port).toBe(5000);
  });

  it("parses JSON content too", async () => {
    const path = join(dir, "c.json");
    await writeFile(path, JSON.stringify({ operational: { concurrency: 8 } }));
    const r = loadServerConfigFile(path);
    expect(r.ok && r.value?.operational?.concurrency).toBe(8);
  });

  it("fails on malformed YAML", async () => {
    const path = join(dir, "bad.yaml");
    await writeFile(path, "infra: : :\n  - broken");
    expect(loadServerConfigFile(path).ok).toBe(false);
  });

  it("fails validation with a field path", async () => {
    const path = join(dir, "invalid.yaml");
    await writeFile(path, "operational:\n  logLevel: shout\n");
    const r = loadServerConfigFile(path);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error).toContain("logLevel");
  });
});

describe("resolveSecretRef", () => {
  it("resolves fromEnv", () => {
    expect(resolveSecretRef({ fromEnv: "FOO" }, { FOO: "bar" })).toMatchObject({ ok: true, value: "bar" });
  });
  it("errors when the env var is unset", () => {
    expect(resolveSecretRef({ fromEnv: "MISSING" }, {}).ok).toBe(false);
  });
  it("resolves fromFile (trimmed)", async () => {
    const p = join(dir, "secret.txt");
    await writeFile(p, "  s3cret\n");
    expect(resolveSecretRef({ fromFile: p }, {})).toMatchObject({ ok: true, value: "s3cret" });
  });
  it("errors on a missing file", () => {
    expect(resolveSecretRef({ fromFile: join(dir, "absent") }, {}).ok).toBe(false);
  });
});

describe("provenance", () => {
  it("stamps ui vs file source and reverts a cleared file key to default", async () => {
    // UI sets log level → source ui
    await updateServerConfig(ctx(), { logLevel: "warn" });
    expect((await serverConfigSources(store)).logLevel).toBe("ui");

    // File declares concurrency → source file; UI logLevel left intact
    await applyFileOperationalConfig(ctx(), parseOk({ concurrency: 5 }), {}, DEFAULTS);
    expect((await serverConfigSources(store)).concurrency).toBe("file");
    expect((await serverConfigSources(store)).logLevel).toBe("ui");

    // Next reload no longer declares concurrency → cleared back to env/default
    await applyFileOperationalConfig(ctx(), parseOk({}), {}, DEFAULTS);
    expect((await serverConfigSources(store)).concurrency).toBe("env");
  });

  it("file value wins and is read by effective*", async () => {
    await applyFileOperationalConfig(ctx(), parseOk({ logLevel: "debug" }), {}, DEFAULTS);
    expect(await effectiveLogLevel(store, "info")).toBe("debug");
    expect((await serverConfigSources(store)).logLevel).toBe("file");
  });

  it("applyOperationalConfig reports the keys it touched", async () => {
    const touched = await applyOperationalConfig(ctx(), parseOk({ logLevel: "warn", concurrency: 3 }), {}, "file");
    expect(touched).toContain("config.logLevel");
    expect(touched).toContain("config.concurrency");
  });

  it("rounds-trips the UI theme via file + UI and reverts a cleared file key", async () => {
    // UI override → source ui, read back by effective*.
    await updateServerConfig(ctx(), { ui: { defaultTheme: "light", enforceTheme: true } });
    expect(await effectiveTheme(store, "dark")).toBe("light");
    expect(await effectiveEnforceTheme(store, false)).toBe(true);
    expect(await serverConfigSources(store)).toMatchObject({ theme: "ui", enforceTheme: "ui" });

    // File declares the theme → becomes file-managed (authoritative).
    await applyFileOperationalConfig(ctx(), parseOk({ ui: { defaultTheme: "dark" } }), {}, DEFAULTS);
    expect(await effectiveTheme(store, "dark")).toBe("dark");
    expect((await serverConfigSources(store)).theme).toBe("file");

    // Next reload no longer declares it → cleared back to the env/boot default.
    await applyFileOperationalConfig(ctx(), parseOk({}), {}, DEFAULTS);
    expect(await effectiveTheme(store, "system")).toBe("system");
    expect((await serverConfigSources(store)).theme).toBe("env");
  });
});

describe("reconcileResources", () => {
  const key = randomBytes(32);

  it("creates, then is idempotent, then updates on drift", async () => {
    const resources = { projects: [{ name: "web", repo: "github.com/a/web", branch: "main" }] };
    const r1 = await reconcileResources(ctx({ secretKey: key }), resources, {}, silentLogger);
    expect(r1.projectsCreated).toBe(1);

    const r2 = await reconcileResources(ctx({ secretKey: key }), resources, {}, silentLogger);
    expect(r2.projectsCreated).toBe(0);
    expect(r2.projectsUpdated).toBe(0);

    const drifted = { projects: [{ name: "web", repo: "github.com/a/web", branch: "develop" }] };
    const r3 = await reconcileResources(ctx({ secretKey: key }), drifted, {}, silentLogger);
    expect(r3.projectsUpdated).toBe(1);
    expect((await store.listProjects()).find((p) => p.name === "web")?.branch).toBe("develop");
  });

  it("reconciles scheduling fields and detects their drift", async () => {
    const r1 = await reconcileResources(ctx({ secretKey: key }), { projects: [{ name: "web", repo: "r", priority: 5, maxConcurrency: 3, worker: { preferredLabels: ["gpu"] } }] }, {}, silentLogger);
    expect(r1.projectsCreated).toBe(1);
    expect((await store.listProjects()).find((p) => p.name === "web")).toMatchObject({ priority: 5, maxConcurrency: 3, preferredLabels: ["gpu"] });

    // Idempotent: same spec → no update.
    const r2 = await reconcileResources(ctx({ secretKey: key }), { projects: [{ name: "web", repo: "r", priority: 5, maxConcurrency: 3, worker: { preferredLabels: ["gpu"] } }] }, {}, silentLogger);
    expect(r2.projectsUpdated).toBe(0);

    // Changing maxConcurrency is drift.
    const r3 = await reconcileResources(ctx({ secretKey: key }), { projects: [{ name: "web", repo: "r", priority: 5, maxConcurrency: 1, worker: { preferredLabels: ["gpu"] } }] }, {}, silentLogger);
    expect(r3.projectsUpdated).toBe(1);
    expect((await store.listProjects()).find((p) => p.name === "web")?.maxConcurrency).toBe(1);
  });

  it("creates a user with a role", async () => {
    const r = await reconcileResources(ctx(), { users: [{ name: "alice", role: "member" }] }, {}, silentLogger);
    expect(r.usersCreated).toBe(1);
    expect((await store.getUserByName("alice"))?.role).toBe("member");
  });

  it("creates a password-less service account when kind=service", async () => {
    const r = await reconcileResources(ctx(), { users: [{ name: "ci-bot", role: "member", kind: "service" }] }, {}, silentLogger);
    expect(r.usersCreated).toBe(1);
    const u = await store.getUserByName("ci-bot");
    expect(u?.kind).toBe("service");
    expect(u?.passwordHash).toBeNull();
  });

  it("provisions a worker identity from a token indirection", async () => {
    const resources = { workers: [{ name: "deployer", token: { fromEnv: "TOK" }, trustedLabels: ["prod"] }] };
    const r1 = await reconcileResources(ctx(), resources, { TOK: "secret-tok" }, silentLogger);
    expect(r1.workersCreated).toBe(1);
    // The presented token verifies and earns the declared trusted labels.
    expect(await store.verifyWorkerIdentity("deployer", hashToken("secret-tok"), 1)).toEqual({ name: "deployer", trustedLabels: ["prod"] });

    // Idempotent re-apply: no create/update churn.
    const r2 = await reconcileResources(ctx(), resources, { TOK: "secret-tok" }, silentLogger);
    expect(r2.workersCreated + r2.workersUpdated).toBe(0);

    // Relabel drift is detected and applied.
    const r3 = await reconcileResources(ctx(), { workers: [{ name: "deployer", token: { fromEnv: "TOK" }, trustedLabels: ["prod", "gpu"] }] }, { TOK: "secret-tok" }, silentLogger);
    expect(r3.workersUpdated).toBe(1);
    expect((await store.getWorkerIdentity("deployer"))?.trustedLabels).toEqual(["prod", "gpu"]);
  });

  it("warns (not throws) on an unresolvable worker identity token", async () => {
    const r = await reconcileResources(ctx(), { workers: [{ name: "deployer", token: { fromEnv: "ABSENT" } }] }, {}, silentLogger);
    expect(r.workersCreated).toBe(0);
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(await store.getWorkerIdentity("deployer")).toBeNull();
  });

  it("prunes unmanaged worker identities only when prune is on", async () => {
    const env = { KEEP: "tok-keep", DROP: "tok-drop" };
    await reconcileResources(ctx(), { workers: [{ name: "keep", token: { fromEnv: "KEEP" } }, { name: "drop", token: { fromEnv: "DROP" } }] }, env, silentLogger);
    const noPrune = await reconcileResources(ctx(), { workers: [{ name: "keep", token: { fromEnv: "KEEP" } }] }, env, silentLogger);
    expect(noPrune.workersPruned).toBe(0);
    expect((await store.listWorkerIdentities()).length).toBe(2);

    const pruned = await reconcileResources(ctx(), { prune: true, workers: [{ name: "keep", token: { fromEnv: "KEEP" } }] }, env, silentLogger);
    expect(pruned.workersPruned).toBe(1);
    expect((await store.listWorkerIdentities()).map((i) => i.name)).toEqual(["keep"]);
  });

  it("warns (not throws) when two identities share a token", async () => {
    const r = await reconcileResources(ctx(), { workers: [{ name: "a", token: { fromEnv: "T" } }, { name: "b", token: { fromEnv: "T" } }] }, { T: "dup" }, silentLogger);
    expect(r.workersCreated).toBe(1);
    expect(r.warnings.some((w) => w.includes("worker identity b"))).toBe(true);
  });

  it("prunes unmanaged projects only when prune is on", async () => {
    await reconcileResources(ctx({ secretKey: key }), { projects: [{ name: "keep", repo: "r" }, { name: "drop", repo: "r" }] }, {}, silentLogger);
    const noPrune = await reconcileResources(ctx({ secretKey: key }), { projects: [{ name: "keep", repo: "r" }] }, {}, silentLogger);
    expect(noPrune.projectsPruned).toBe(0);
    expect((await store.listProjects()).length).toBe(2);

    const pruned = await reconcileResources(ctx({ secretKey: key }), { prune: true, projects: [{ name: "keep", repo: "r" }] }, {}, silentLogger);
    expect(pruned.projectsPruned).toBe(1);
    expect((await store.listProjects()).map((p) => p.name)).toEqual(["keep"]);
  });
});

function parseOk(op: Parameters<typeof operationalToUpdateConfig>[0]) {
  const r = parseUpdateConfigRequest(operationalToUpdateConfig(op));
  if (!r.ok) throw new Error(r.error.error);
  return r.value;
}

describe("externalBaseUrl (runtime-editable knob)", () => {
  it("persists a UI override, applies it live (normalized), and reports provenance", async () => {
    let live: string | undefined;
    const r = await updateServerConfig(ctx(), { externalBaseUrl: "https://fw.test/" }, { setExternalBaseUrl: (v) => { live = v; } });
    expect(r.ok).toBe(true);
    expect(live).toBe("https://fw.test"); // trailing slash trimmed
    expect(await effectiveExternalBaseUrl(store, undefined)).toBe("https://fw.test");
    expect((await serverConfigSources(store)).externalBaseUrl).toBe("ui");
  });

  it("clears with null and falls back to the boot value", async () => {
    let live: string | undefined = "sentinel";
    await updateServerConfig(ctx(), { externalBaseUrl: "https://fw.test" }, {});
    await updateServerConfig(ctx(), { externalBaseUrl: null }, { setExternalBaseUrl: (v) => { live = v; } });
    expect(live).toBeUndefined();
    expect(await effectiveExternalBaseUrl(store, "https://boot.test")).toBe("https://boot.test");
  });

  it("file value re-stamps and wins over a prior UI override (file authoritative)", async () => {
    await updateServerConfig(ctx(), { externalBaseUrl: "https://ui.test" }, {});
    expect((await serverConfigSources(store)).externalBaseUrl).toBe("ui");
    const fileCfg = parseUpdateConfigRequest({ externalBaseUrl: "https://file.test" });
    if (!fileCfg.ok) throw new Error(fileCfg.error.error);
    await applyFileOperationalConfig(ctx(), fileCfg.value, {}, DEFAULTS);
    expect(await effectiveExternalBaseUrl(store, undefined)).toBe("https://file.test");
    expect((await serverConfigSources(store)).externalBaseUrl).toBe("file");
  });
});

describe("onboardingDismissed (one-time instance flag)", () => {
  it("defaults to false and persists a UI override to true", async () => {
    expect(await effectiveOnboardingDismissed(store)).toBe(false);
    const r = await updateServerConfig(ctx(), { onboardingDismissed: true });
    expect(r.ok).toBe(true);
    expect(await effectiveOnboardingDismissed(store)).toBe(true);
  });
});
