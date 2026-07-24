import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { hashToken } from "../src/auth.js";
import type { ServiceContext } from "../src/services/index.js";
import {
  createWorkerIdentity,
  deleteWorkerIdentity,
  listWorkerIdentities,
  rotateWorkerIdentityToken,
  updateWorkerIdentity,
} from "../src/worker-identities.js";

let dir: string;
let store: RunStore;
const ctx = (): ServiceContext => ({
  store,
  logsRoot: join(dir, "runs"),
  env: {},
  genId: () => "r1",
  now: () => 1000,
  actor: "admin",
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-wid-"));
  store = await openRunStore(join(dir, "state.db"));
});
afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("worker identity service", () => {
  it("mints an identity, returns the token once, and stores only its hash", async () => {
    const r = await createWorkerIdentity(ctx(), {
      name: "deployer",
      trustedLabels: ["prod"],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.token).toMatch(/^fww_/);
    // The returned token verifies; the stored record exposes no token value.
    expect(
      await store.verifyWorkerIdentity("deployer", hashToken(r.value.token), 1)
    ).toEqual({ name: "deployer", trustedLabels: ["prod"] });
    expect(JSON.stringify(await listWorkerIdentities(ctx()))).not.toContain(
      r.value.token
    );
    expect((await listWorkerIdentities(ctx()))[0]).toMatchObject({
      name: "deployer",
      trustedLabels: ["prod"],
      revoked: false,
    });
    // Audited.
    expect(
      (await store.listAudit()).some(
        (a) => a.action === "worker.identity.create"
      )
    ).toBe(true);
  });

  it("rejects a duplicate name", async () => {
    await createWorkerIdentity(ctx(), { name: "deployer" });
    expect(
      await createWorkerIdentity(ctx(), { name: "deployer" })
    ).toMatchObject({
      ok: false,
      error: {
        kind: "conflict",
        code: "workerIdentities.alreadyExists",
        params: { name: "deployer" },
      },
    });
  });

  it("rejects an invalid name without touching the store", async () => {
    expect(
      await createWorkerIdentity(ctx(), { name: "bad name!" })
    ).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(await listWorkerIdentities(ctx())).toEqual([]);
  });

  it("rotates the token, invalidating the old one", async () => {
    const created = await createWorkerIdentity(ctx(), {
      name: "deployer",
      trustedLabels: ["prod"],
    });
    if (!created.ok) throw new Error("setup");
    const rotated = await rotateWorkerIdentityToken(ctx(), "deployer");
    if (!rotated.ok) throw new Error("rotate failed");
    expect(rotated.value.token).not.toBe(created.value.token);
    expect(
      await store.verifyWorkerIdentity(
        "deployer",
        hashToken(created.value.token),
        1
      )
    ).toBeNull();
    expect(
      (
        await store.verifyWorkerIdentity(
          "deployer",
          hashToken(rotated.value.token),
          1
        )
      )?.trustedLabels
    ).toEqual(["prod"]);
  });

  it("relabels and revokes (fail closed), then restores", async () => {
    const created = await createWorkerIdentity(ctx(), {
      name: "deployer",
      trustedLabels: ["prod"],
    });
    if (!created.ok) throw new Error("setup");

    expect(
      await updateWorkerIdentity(ctx(), "deployer", {
        trustedLabels: ["prod", "gpu"],
      })
    ).toMatchObject({ ok: true });
    expect((await store.getWorkerIdentity("deployer"))?.trustedLabels).toEqual([
      "prod",
      "gpu",
    ]);

    expect(
      await updateWorkerIdentity(ctx(), "deployer", { revoked: true })
    ).toMatchObject({ ok: true, value: { revoked: true } });
    expect(
      await store.verifyWorkerIdentity(
        "deployer",
        hashToken(created.value.token),
        1
      )
    ).toBeNull();

    expect(
      await updateWorkerIdentity(ctx(), "deployer", { revoked: false })
    ).toMatchObject({ ok: true });
    expect(
      (
        await store.verifyWorkerIdentity(
          "deployer",
          hashToken(created.value.token),
          1
        )
      )?.trustedLabels
    ).toEqual(["prod", "gpu"]);
  });

  it("404s updates/rotations/deletes of an unknown identity", async () => {
    expect(
      await updateWorkerIdentity(ctx(), "ghost", { revoked: true })
    ).toMatchObject({
      ok: false,
      error: { kind: "not_found", code: "workerIdentities.notFound" },
    });
    expect(await rotateWorkerIdentityToken(ctx(), "ghost")).toMatchObject({
      ok: false,
      error: { kind: "not_found", code: "workerIdentities.notFound" },
    });
    expect(await deleteWorkerIdentity(ctx(), "ghost")).toMatchObject({
      ok: false,
      error: { kind: "not_found", code: "workerIdentities.notFound" },
    });
  });

  it("deletes an identity", async () => {
    await createWorkerIdentity(ctx(), { name: "deployer" });
    expect(await deleteWorkerIdentity(ctx(), "deployer")).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
    expect(await listWorkerIdentities(ctx())).toEqual([]);
  });
});
