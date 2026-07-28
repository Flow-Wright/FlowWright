import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import {
  createCredential,
  deleteCredential,
  getCredentialDetail,
  listCredentials,
  reencryptStoredCredentials,
  rotateCredential,
  setCredentialWorkerLabels,
  type ServiceContext,
} from "../src/services/index.js";
import { decryptSecret, encryptSecret } from "../src/secrets.js";
import { reencryptAll } from "../src/key-rotation.js";

let work: string;
let store: RunStore;
let ctx: ServiceContext;
const key = randomBytes(32);

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-credsvc-"));
  store = await openRunStore(join(work, "state.db"));
  ctx = {
    store,
    logsRoot: join(work, "runs"),
    env: {},
    genId: () => "x",
    secretKey: key,
    actor: "admin",
    now: () => 1000,
  };
});

afterEach(async () => {
  store.close();
  await rm(work, { recursive: true, force: true });
});

/** Read the encrypted value straight from the store and decrypt it (test-only). */
async function storedValue(id: string): Promise<string> {
  const row = await store.getCredential(id);
  return decryptSecret(key, row!.valueEnc!);
}

describe("credential services", () => {
  it("rotates a value, keeps the id, and audits without the value", async () => {
    await store.addProject({
      id: "p1",
      workspaceId: "ws-default",
      slug: "p",
      name: "P1",
      repo: "r",
      branch: null,
      file: "pipeline.ts",
      setup: null,
      schedule: null,
      archived: false,
      createdAt: 0,
      requiredLabels: [],
      requiredCapabilities: [],
      priority: 0,
      maxConcurrency: null,
      preferredLabels: [],
    });
    const created = await createCredential(ctx, {
      name: "tok",
      type: "secretText",
      scope: { kind: "project", projectId: "p1" },
      value: "old-value",
    });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.value.id : "";
    expect(await storedValue(id)).toBe("old-value");

    const rotated = await rotateCredential(ctx, id, {
      type: "secretText",
      value: "new-value-xyz",
    });
    expect(rotated.ok).toBe(true);
    if (rotated.ok) expect(rotated.value.id).toBe(id); // stable id
    expect(await storedValue(id)).toBe("new-value-xyz");

    const audit = await store.listAudit({ target: id });
    const rotate = audit.find((a) => a.action === "credential.rotate");
    expect(rotate).toBeDefined();
    expect(JSON.stringify(audit)).not.toContain("new-value-xyz");
    expect(JSON.stringify(audit)).not.toContain("old-value");
  });

  it("rejects rotating to a different credential type", async () => {
    await store.addProject({
      id: "p1",
      workspaceId: "ws-default",
      slug: "p",
      name: "P1",
      repo: "r",
      branch: null,
      file: "pipeline.ts",
      setup: null,
      schedule: null,
      archived: false,
      createdAt: 0,
      requiredLabels: [],
      requiredCapabilities: [],
      priority: 0,
      maxConcurrency: null,
      preferredLabels: [],
    });
    const created = await createCredential(ctx, {
      name: "tok",
      type: "secretText",
      scope: { kind: "project", projectId: "p1" },
      value: "v",
    });
    const id = created.ok ? created.value.id : "";
    const res = await rotateCredential(ctx, id, {
      type: "usernamePassword",
      username: "u",
      password: "p",
    });
    expect(res.ok).toBe(false);
    if (!res.ok)
      expect(res.error).toMatchObject({
        kind: "invalid",
        code: "credentials.typeMismatch",
        params: { type: "secretText" },
      });
  });

  it("detail returns dependents derived from credential.use audit, with no value", async () => {
    await store.addProject({
      id: "p1",
      workspaceId: "ws-default",
      slug: "p",
      name: "Proj One",
      repo: "r",
      branch: null,
      file: "pipeline.ts",
      setup: null,
      schedule: null,
      archived: false,
      createdAt: 0,
      requiredLabels: [],
      requiredCapabilities: [],
      priority: 0,
      maxConcurrency: null,
      preferredLabels: [],
    });
    const created = await createCredential(ctx, {
      name: "tok",
      type: "secretText",
      scope: { kind: "project", projectId: "p1" },
      value: "pl41ntext-v4lue",
    });
    const id = created.ok ? created.value.id : "";
    // Simulate runtime use audits (what the resolver emits).
    await store.appendAudit({
      at: 2000,
      actor: "system",
      action: "credential.use",
      target: id,
      details: JSON.stringify({
        projectId: "p1",
        stageId: "deploy",
        runId: "r1",
      }),
    });
    await store.appendAudit({
      at: 3000,
      actor: "system",
      action: "credential.use",
      target: id,
      details: JSON.stringify({
        projectId: "p1",
        stageId: "publish",
        runId: "r2",
      }),
    });

    const detail = await getCredentialDetail(ctx, id);
    expect(detail.ok).toBe(true);
    if (detail.ok) {
      expect(detail.value.dependents).toHaveLength(1);
      expect(detail.value.dependents[0]!.projectName).toBe("Proj One");
      expect(detail.value.dependents[0]!.stages.sort()).toEqual([
        "deploy",
        "publish",
      ]);
      expect(JSON.stringify(detail.value)).not.toContain("pl41ntext-v4lue");
      // audit trail includes the create + the two uses
      expect(
        detail.value.audit.some((a) => a.action === "credential.create")
      ).toBe(true);
      expect(
        detail.value.audit.filter((a) => a.action === "credential.use")
      ).toHaveLength(2);
    }
  });

  it("delete removes the credential and records an audit", async () => {
    const created = await createCredential(ctx, {
      name: "g",
      type: "secretText",
      scope: { kind: "instance" },
      value: "v",
    });
    const id = created.ok ? created.value.id : "";
    const listed = await listCredentials(ctx);
    expect(listed.ok && (listed as { value: unknown[] }).value).toBeTruthy();
    const del = await deleteCredential(ctx, id);
    expect(del.ok && del.value.deleted).toBe(true);
    expect(await store.getCredential(id)).toBeNull();
    expect(
      (await store.listAudit({ target: id })).some(
        (a) => a.action === "credential.delete"
      )
    ).toBe(true);
  });
});

describe("credential worker trust + key rotation", () => {
  it("restricts a credential to worker labels and reports it on the DTO", async () => {
    const created = await createCredential(ctx, {
      name: "prod-key",
      type: "secretText",
      scope: { kind: "instance" },
      value: "v",
      allowedWorkerLabels: ["prod"],
    });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.value.id : "";
    if (created.ok) expect(created.value.allowedWorkerLabels).toEqual(["prod"]);
    expect((await store.getCredential(id))?.allowedWorkerLabels).toEqual([
      "prod",
    ]);
  });

  it("updates worker labels via the scope-update service with an audit", async () => {
    const created = await createCredential(ctx, {
      name: "c",
      type: "secretText",
      scope: { kind: "instance" },
      value: "v",
    });
    const id = created.ok ? created.value.id : "";
    const res = await setCredentialWorkerLabels(ctx, id, {
      allowedWorkerLabels: ["prod", "linux"],
    });
    expect(res.ok && res.value.allowedWorkerLabels).toEqual(["prod", "linux"]);
    // Clearing restores unrestricted.
    const cleared = await setCredentialWorkerLabels(ctx, id, {
      allowedWorkerLabels: [],
    });
    expect(cleared.ok && cleared.value.allowedWorkerLabels).toBeNull();
    expect(
      (await store.listAudit({ target: id })).some(
        (a) => a.action === "credential.scope.update"
      )
    ).toBe(true);
  });

  it("re-encrypts stored credentials under a new key, keeping plaintext", async () => {
    await store.addProject({
      id: "p1",
      workspaceId: "ws-default",
      slug: "p",
      name: "P1",
      repo: "r",
      branch: null,
      file: "pipeline.ts",
      setup: null,
      schedule: null,
      archived: false,
      createdAt: 0,
      requiredLabels: [],
      requiredCapabilities: [],
      priority: 0,
      maxConcurrency: null,
      preferredLabels: [],
    });
    const c = await createCredential(ctx, {
      name: "tok",
      type: "secretText",
      scope: { kind: "project", projectId: "p1" },
      value: "cred-plain",
    });
    const id = c.ok ? c.value.id : "";

    const newKey = randomBytes(32);
    const report = await reencryptStoredCredentials(ctx, newKey);
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.credentials.rotated).toBe(1);
      expect(report.value.credentials.failed).toHaveLength(0);
    }
    // The stored blob now decrypts under the NEW key with the same plaintext…
    expect(
      decryptSecret(newKey, (await store.getCredential(id))!.valueEnc!)
    ).toBe("cred-plain");
    // …and no longer under the old key.
    const blob = (await store.getCredential(id))!.valueEnc!;
    expect(() => decryptSecret(key, blob)).toThrow();
  });

  it("reports an undecryptable blob without failing the rest", async () => {
    const c = await createCredential(ctx, {
      name: "ok",
      type: "secretText",
      scope: { kind: "instance" },
      value: "fine",
    });
    const okId = c.ok ? c.value.id : "";
    // A credential whose blob was encrypted under some OTHER key — undecryptable here.
    await store.createCredential({
      id: "cred-bad",
      name: "bad",
      type: "secretText",
      scopeKind: "instance",
      scopeRef: null,
      provider: "builtin",
      valueEnc: encryptSecret(randomBytes(32), "x"),
      createdAt: 1,
    });

    const report = await reencryptStoredCredentials(ctx, randomBytes(32));
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.credentials.rotated).toBe(1); // only the good one
      expect(report.value.credentials.failed.map((f) => f.id)).toEqual([
        "cred-bad",
      ]);
    }
    expect(okId).not.toBe("");
  });

  it("rotates active MFA secrets alongside credentials", async () => {
    await store.addUser({ id: "u1", name: "alice", tokenHash: "th", role: "admin", createdAt: 1, passwordHash: "ph", forcePasswordChange: false });
    await store.createMfaMethod({ id: "m1", userId: "u1", kind: "totp", state: "active", secretEnc: encryptSecret(key, "JBSWY3DPEHPK3PXP"), createdAt: 1, verifiedAt: 1, pendingExpiresAt: null, lastUsedCounter: null });
    const newKey = randomBytes(32);
    const report = await reencryptStoredCredentials(ctx, newKey);
    expect(report.ok).toBe(true);
    if (report.ok) expect(report.value.mfa.rotated).toBe(1);
    // The secret now decrypts under the NEW key with the same plaintext.
    expect(decryptSecret(newKey, (await store.getMfaMethod("u1"))!.secretEnc)).toBe("JBSWY3DPEHPK3PXP");
  });

  it("aborts the whole rotation if any MFA secret cannot be decrypted", async () => {
    await store.addUser({ id: "u1", name: "alice", tokenHash: "th", role: "admin", createdAt: 1, passwordHash: "ph", forcePasswordChange: false });
    // Secret encrypted under some OTHER key — undecryptable under `key`.
    const badBlob = encryptSecret(randomBytes(32), "SEED");
    await store.createMfaMethod({ id: "m1", userId: "u1", kind: "totp", state: "active", secretEnc: badBlob, createdAt: 1, verifiedAt: 1, pendingExpiresAt: null, lastUsedCounter: null });
    await expect(reencryptAll(store, key, randomBytes(32))).rejects.toThrow(/rotation aborted/);
    // Nothing was rewritten — the bad blob is untouched.
    expect((await store.getMfaMethod("u1"))!.secretEnc).toBe(badBlob);
  });

  it("leaves provider-backed credentials untouched during key rotation", async () => {
    await store.createCredential({
      id: "cred-ext",
      name: "ext",
      type: "secretText",
      scopeKind: "instance",
      scopeRef: null,
      provider: "env",
      providerRef: "X",
      valueEnc: null,
      createdAt: 1,
    });
    const report = await reencryptStoredCredentials(ctx, randomBytes(32));
    expect(report.ok && report.value.credentials.rotated).toBe(0);
    expect((await store.getCredential("cred-ext"))?.valueEnc).toBeNull();
  });
});

it("refuses to rotate a provider-backed credential", async () => {
  const created = await createCredential(ctx, {
    name: "vault-token",
    type: "secretText",
    scope: { kind: "instance" },
    provider: "env",
    providerRef: "VAULT_TOKEN",
  });
  if (!created.ok) throw new Error("create failed");

  // Rotation writes an encrypted value; on a provider-backed row nothing would
  // ever read it, and the resolver keeps calling the external provider.
  const rotated = await rotateCredential(ctx, created.value.id, { type: "secretText", value: "ignored" });
  expect(rotated).toMatchObject({ ok: false, error: { kind: "conflict", code: "credentials.providerBacked" } });

  const row = await store.getCredential(created.value.id);
  expect(row?.valueEnc ?? null).toBeNull();
});
