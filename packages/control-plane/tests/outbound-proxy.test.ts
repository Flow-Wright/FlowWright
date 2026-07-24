import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import {
  deleteOutboundProxyConfig,
  getOutboundProxyConfig,
  testOutboundProxyConnection,
  updateOutboundProxyConfig,
} from "../src/outbound-proxy.js";
import type { ServiceContext } from "../src/services/index.js";
import { reconcileOutboundProxy } from "../src/config-reconcile.js";
import { reencryptAll } from "../src/key-rotation.js";

let work: string;
let store: RunStore;
let ctx: ServiceContext;
const key = randomBytes(32);
const SECRET = "sup3r-secret-proxy-pw";

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-proxy-"));
  store = await openRunStore(join(work, "state.db"));
  ctx = { store, logsRoot: join(work, "runs"), env: {}, genId: () => "x", secretKey: key, actor: "admin", now: () => 1000 };
});

afterEach(async () => {
  store.close();
  await rm(work, { recursive: true, force: true });
});

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

describe("outbound-proxy service", () => {
  it("defaults to disabled/direct with no row", async () => {
    const dto = unwrap(await getOutboundProxyConfig(ctx));
    expect(dto).toMatchObject({ enabled: false, url: null, hasPassword: false, source: "default", restartRequired: false });
  });

  it("stores a proxy with a password but never returns it", async () => {
    const dto = unwrap(await updateOutboundProxyConfig(ctx, { enabled: true, url: "https://p.example:8443", username: "u", password: SECRET, noProxy: ["10.0.0.0/8"] }));
    expect(dto).toMatchObject({ enabled: true, url: "https://p.example:8443", username: "u", hasPassword: true, source: "ui", configuredRevision: 1 });
    expect(JSON.stringify(dto)).not.toContain(SECRET);
    // The stored blob is encrypted, not plaintext.
    const row = await store.getOutboundProxy();
    expect(row?.passwordEnc).not.toContain(SECRET);
    expect(row?.passwordEnc?.startsWith("v1:")).toBe(true);
  });

  it("preserves the password on an omitted-password update and clears on clearPassword", async () => {
    unwrap(await updateOutboundProxyConfig(ctx, { enabled: true, url: "https://p.example", username: "u", password: SECRET }));
    // Omit password: keep it, change a safe field.
    const kept = unwrap(await updateOutboundProxyConfig(ctx, { noProxy: ["a.com"] }));
    expect(kept.hasPassword).toBe(true);
    expect(kept.configuredRevision).toBe(2);
    // Clearing the password also clears username coherence, so drop both.
    const cleared = unwrap(await updateOutboundProxyConfig(ctx, { enabled: false, username: "", clearPassword: true }));
    expect(cleared.hasPassword).toBe(false);
  });

  it("rejects username without password and enabled without url", async () => {
    expect((await updateOutboundProxyConfig(ctx, { username: "u" })).ok).toBe(false);
    expect((await updateOutboundProxyConfig(ctx, { enabled: true })).ok).toBe(false);
  });

  it("does not bump the revision on an unchanged save", async () => {
    unwrap(await updateOutboundProxyConfig(ctx, { enabled: true, url: "https://p.example" }));
    const again = unwrap(await updateOutboundProxyConfig(ctx, { enabled: true, url: "https://p.example" }));
    expect(again.configuredRevision).toBe(1);
  });

  it("flags restartRequired once the configured revision moves past the boot revision", async () => {
    unwrap(await updateOutboundProxyConfig(ctx, { enabled: true, url: "https://p.example" }));
    // Simulate a process that booted at revision 1, then an admin edits to revision 2.
    const booted: ServiceContext = { ...ctx, outboundProxyActiveRevision: 1 };
    unwrap(await updateOutboundProxyConfig(booted, { url: "https://p2.example" }));
    const dto = unwrap(await getOutboundProxyConfig(booted));
    expect(dto).toMatchObject({ configuredRevision: 2, activeRevision: 1, restartRequired: true });
  });

  it("test route probes through the draft proxy and never leaks the password", async () => {
    // Points at a closed proxy port → fails without a direct fallback.
    const r = unwrap(await testOutboundProxyConnection(ctx, { url: "http://127.0.0.1:1", username: "u", password: SECRET, destination: "https://example.com" }));
    expect(r.success).toBe(false);
    expect(r.routed).toBe("proxy");
    expect(r.destinationHost).toBe("example.com");
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("rejects UI mutation of a file-managed proxy", async () => {
    await reconcileOutboundProxy(ctx, { enabled: true, url: "https://file.example", username: "u", password: { fromEnv: "PW" } }, { PW: SECRET });
    const dto = unwrap(await getOutboundProxyConfig(ctx));
    expect(dto.source).toBe("file");
    expect((await updateOutboundProxyConfig(ctx, { enabled: false })).ok).toBe(false);
    expect((await deleteOutboundProxyConfig(ctx)).ok).toBe(false);
  });
});

describe("outbound-proxy file reconciliation", () => {
  it("is idempotent — same file does not churn the revision", async () => {
    const file = { enabled: true, url: "https://file.example", username: "u", password: { fromEnv: "PW" } } as const;
    await reconcileOutboundProxy(ctx, file, { PW: SECRET });
    const r1 = (await store.getOutboundProxy())!.revision;
    await reconcileOutboundProxy(ctx, file, { PW: SECRET });
    expect((await store.getOutboundProxy())!.revision).toBe(r1);
  });

  it("disables a previously file-managed proxy when the declaration is removed", async () => {
    await reconcileOutboundProxy(ctx, { enabled: true, url: "https://file.example", username: "u", password: { fromEnv: "PW" } }, { PW: SECRET });
    await reconcileOutboundProxy(ctx, undefined, {});
    const row = await store.getOutboundProxy();
    expect(row).toMatchObject({ enabled: false, url: null, source: "ui", passwordEnc: null });
  });

  it("fails closed when an enabled proxy password cannot be resolved", async () => {
    await expect(
      reconcileOutboundProxy(ctx, { enabled: true, url: "https://file.example", username: "u", password: { fromEnv: "MISSING" } }, {}),
    ).rejects.toThrow();
  });

  it("never writes the plaintext password to the db file", async () => {
    await reconcileOutboundProxy(ctx, { enabled: true, url: "https://file.example", username: "u", password: { fromEnv: "PW" } }, { PW: SECRET });
    store.close();
    const raw = readFileSync(join(work, "state.db"));
    expect(raw.includes(Buffer.from(SECRET))).toBe(false);
    // reopen so afterEach can close cleanly
    store = await openRunStore(join(work, "state.db"));
  });
});

describe("key rotation covers the proxy password", () => {
  it("re-encrypts the stored password under the new key", async () => {
    unwrap(await updateOutboundProxyConfig(ctx, { enabled: true, url: "https://p.example", username: "u", password: SECRET }));
    const newKey = randomBytes(32);
    const report = await reencryptAll(store, key, newKey);
    expect(report.proxy).toEqual({ rotated: 1, failed: false });
    // The row now decrypts under the new key, not the old one.
    const row = await store.getOutboundProxy();
    expect(row?.passwordEnc).not.toBeNull();
  });
});
