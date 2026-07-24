/**
 * Account-link flow: the signed state round-trips and rejects tampering/expiry, and
 * completing a link exchanges the OAuth code for the user's provider identity and persists
 * it (single-use, matched later by member sync).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import * as svc from "../src/services/index.js";
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider } from "../src/source-control/fake-provider.js";
import { signAccountLinkState, verifyAccountLinkState } from "../src/source-control/install-state.js";
import { startAccountLink, completeAccountLink, listUserIdentities } from "../src/source-control/account-link.js";

const secret = Buffer.alloc(32, 9);

describe("account-link state", () => {
  it("round-trips a valid state and rejects tamper/expiry/mismatch", () => {
    const token = signAccountLinkState(secret, { userId: "u-1", provider: "fake", configId: "fake", exp: 1000, nonce: "n" });
    expect(verifyAccountLinkState(secret, token, 500)).toMatchObject({ userId: "u-1", provider: "fake", configId: "fake" });
    // Expired.
    expect(verifyAccountLinkState(secret, token, 2000)).toBeNull();
    // Tampered body.
    expect(verifyAccountLinkState(secret, `x${token}`, 500)).toBeNull();
    // Wrong secret.
    expect(verifyAccountLinkState(Buffer.alloc(32, 1), token, 500)).toBeNull();
  });
});

describe("startAccountLink / completeAccountLink", () => {
  let dir: string;
  let store: RunStore;
  let provider: FakeSourceControlProvider;

  function ctx(): svc.ServiceContext {
    return { store, logsRoot: join(dir, "runs"), env: {}, now: () => 500, genId: () => "id", actor: "test", providerRegistry: new SourceControlProviderRegistry([provider]), secretKey: secret };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-link-"));
    store = await openRunStore(join(dir, "state.db"));
    provider = new FakeSourceControlProvider({ accountLinkUrlBuilder: (s) => `https://fake.test/oauth?state=${s}`, exchangeUserOAuth: (code) => ({ providerUserId: `p-${code}`, login: `login-${code}` }) });
    await store.addUser({ id: "u-1", name: "user1", tokenHash: "t", kind: "human", role: "member", createdAt: 0 });
  });
  afterEach(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("starts a link and completes it, persisting the proven identity", async () => {
    const start = await startAccountLink(ctx(), "u-1", "fake");
    expect(start.ok).toBe(true);
    const url = new URL((start as { value: { url: string } }).value.url);
    const state = url.searchParams.get("state")!;

    const done = await completeAccountLink(ctx(), { provider: "fake", configId: "fake", code: "abc", state });
    expect(done).toMatchObject({ ok: true, value: { userId: "u-1" } });
    const identities = await listUserIdentities(ctx(), "u-1");
    expect((identities as { value: unknown[] }).value).toMatchObject([{ configId: "fake", provider: "fake", login: "login-abc" }]);
    // The store maps the proven provider id back to the user (what member sync uses).
    expect((await store.findUserByExternalIdentity("fake", "p-abc"))?.userId).toBe("u-1");
  });

  it("rejects a replayed state (single-use)", async () => {
    const start = await startAccountLink(ctx(), "u-1", "fake");
    const state = new URL((start as { value: { url: string } }).value.url).searchParams.get("state")!;
    expect((await completeAccountLink(ctx(), { provider: "fake", configId: "fake", code: "abc", state })).ok).toBe(true);
    // Same signed state again → rejected.
    expect((await completeAccountLink(ctx(), { provider: "fake", configId: "fake", code: "abc", state })).ok).toBe(false);
  });
});
