import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openRunStore, type RunStore, type SmtpConfigRow } from "@flowwright/runtime";
import { deleteSmtpConfig, getSmtpConfig, updateSmtpConfig } from "../src/smtp-config.js";
import type { ServiceContext } from "../src/services/index.js";
import { reconcileSmtpConfig } from "../src/config-reconcile.js";

let work: string;
let store: RunStore;
let ctx: ServiceContext;
let applied: (SmtpConfigRow | null)[];
const key = randomBytes(32);
const SECRET = "sup3r-secret-smtp-pw";

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-smtp-"));
  store = await openRunStore(join(work, "state.db"));
  applied = [];
  ctx = {
    store,
    logsRoot: join(work, "runs"),
    env: {},
    genId: () => "x",
    secretKey: key,
    actor: "admin",
    now: () => 1000,
    smtpApply: (row) => applied.push(row),
  };
});

afterEach(async () => {
  store.close();
  await rm(work, { recursive: true, force: true });
});

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

describe("smtp-config service", () => {
  it("defaults to disabled with no row", async () => {
    const dto = unwrap(await getSmtpConfig(ctx));
    expect(dto).toMatchObject({ enabled: false, host: null, hasPassword: false, source: "default" });
  });

  it("stores a config with a password but never returns it, and hot-applies", async () => {
    const dto = unwrap(
      await updateSmtpConfig(ctx, {
        enabled: true,
        host: "smtp.example.com",
        port: 587,
        tls: "starttls",
        username: "u",
        password: SECRET,
        from: "no-reply@example.com",
        externalBaseUrl: "https://fw.example.com",
      }),
    );
    expect(dto).toMatchObject({ enabled: true, host: "smtp.example.com", hasPassword: true, source: "ui", configuredRevision: 1, activeRevision: 1 });
    expect(JSON.stringify(dto)).not.toContain(SECRET);
    // Stored blob is encrypted, not plaintext.
    const row = await store.getSmtpConfig();
    expect(row?.passwordEnc).not.toContain(SECRET);
    // Hot-applied to the running worker exactly once.
    expect(applied).toHaveLength(1);
    expect(applied[0]?.enabled).toBe(true);
  });

  it("rejects an enabled config missing essentials", async () => {
    const r = await updateSmtpConfig(ctx, { enabled: true, host: "", from: "", externalBaseUrl: "https://fw.example.com" });
    expect(r.ok).toBe(false);
  });

  it("rejects a username without a password", async () => {
    const r = await updateSmtpConfig(ctx, { enabled: true, host: "h", from: "f@x.com", externalBaseUrl: "https://x.com", username: "u" });
    expect(r.ok).toBe(false);
  });

  it("refuses to edit a file-managed config", async () => {
    await reconcileSmtpConfig(
      ctx,
      { enabled: true, transport: "smtp", host: "smtp.file", port: 25, tls: "none", from: "f@x.com", externalBaseUrl: "https://x.com", timeoutMs: 15000, maxAttempts: 8 },
      {},
    );
    const r = await updateSmtpConfig(ctx, { host: "hacked" });
    expect(r.ok).toBe(false);
    expect(unwrap(await getSmtpConfig(ctx)).source).toBe("file");
  });

  it("disable clears the row and hot-applies off", async () => {
    await updateSmtpConfig(ctx, { enabled: true, host: "h", port: 587, tls: "starttls", from: "f@x.com", externalBaseUrl: "https://x.com" });
    const dto = unwrap(await deleteSmtpConfig(ctx));
    expect(dto.enabled).toBe(false);
    expect(applied.at(-1)?.enabled).toBe(false);
  });
});
