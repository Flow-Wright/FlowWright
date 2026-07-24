/**
 * OAuth refresh-token rotation is serialized on the credential row: GitLab-style
 * refresh tokens are single-use, so two concurrent callers must not both spend the
 * same one. The lock winner rotates; the queued caller reuses the fresh token.
 */
import { describe, it, expect } from "vitest";
import { openRunStore } from "@flowwright/runtime";
import { SourceControlProviderRegistry, type NormalizedInstallation } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider } from "../src/source-control/fake-provider.js";
import { resolveInstallationAuth, encodeTokenBlob, type AuthResolveContext } from "../src/source-control/installation-auth.js";

const SECRET = Buffer.alloc(32, 7);
const NOW = 10_000; // fixed clock: old token (exp 9_000) is expired, new (exp 100_000) is fresh

describe("OAuth refresh under concurrency", () => {
  it("spends the refresh token once and hands both callers the rotated token", async () => {
    const store = await openRunStore(":memory:");
    const registry = new SourceControlProviderRegistry();
    const ctx: AuthResolveContext = { store, secretKey: SECRET, providerRegistry: registry, now: () => NOW };

    let refreshCount = 0;
    const fake = new FakeSourceControlProvider({ installations: [{ providerInstallationId: "inst-1", accountId: "a", accountLogin: "acme", repositories: [] }] });
    fake.refreshBehavior = (): NormalizedInstallation => {
      refreshCount++;
      return {
        providerInstallationId: "inst-1",
        accountId: "a",
        accountLogin: "acme",
        accountType: "organization",
        baseUrl: null,
        repositorySelection: "selected",
        permissions: {},
        credentials: { token: "new-access", refreshToken: "rt-2", expiresAt: 100_000 },
      };
    };
    registry.register(fake, "fake");

    const credId = "cred-1";
    await store.createCredential({
      id: credId,
      name: "scm:fake:inst-1:token",
      type: "secretText",
      scopeKind: "workspace",
      scopeRef: "ws-1",
      provider: "builtin",
      valueEnc: encodeTokenBlob(ctx, { token: "old-access", refreshToken: "rt-1", expiresAt: 9_000 }),
      createdAt: 0,
    });
    await store.createProviderInstallation({
      id: "row-1",
      workspaceId: "ws-1",
      provider: "fake",
      configId: "fake",
      providerInstallationId: "inst-1",
      accountId: "a",
      accountLogin: "acme",
      accountType: "organization",
      state: "active",
      permissions: {},
      repositorySelection: "selected",
      credentialId: credId,
      createdAt: 0,
    });
    const installation = await store.getProviderInstallation("row-1");
    expect(installation).not.toBeNull();

    const [a, b] = await Promise.all([resolveInstallationAuth(ctx, installation!), resolveInstallationAuth(ctx, installation!)]);

    // Exactly one provider call; both callers see the rotated access token.
    expect(refreshCount).toBe(1);
    expect(a.token).toBe("new-access");
    expect(b.token).toBe("new-access");

    // The rotated blob was persisted: a later resolve finds it fresh and does not refresh again.
    const again = await resolveInstallationAuth(ctx, installation!);
    expect(again.token).toBe("new-access");
    expect(refreshCount).toBe(1);
  });
});
