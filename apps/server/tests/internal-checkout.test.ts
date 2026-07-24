/**
 * The internal checkout-credential endpoint is what keeps provider App keys off
 * standalone workers: the worker asks the control plane to mint the short-lived
 * git token instead of holding the App key itself. Its trust gate is the worker's
 * enrollment identity (fail-closed), and it only mints for provider-triggered runs.
 */
import { describe, it, expect } from "vitest";
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { hashToken, SourceControlProviderRegistry, FakeSourceControlProvider, type ServiceContext } from "@flowwright/control-plane";
import { InternalRunsController } from "../src/runs/internal-runs.controller.js";

const TOKEN = "fww_worker_token";
const providerRun = {
  id: "r1",
  source: { provider: "fake", configId: "fake", repositoryId: "100", eventType: "push", ref: "main", changeNumber: null, deliveryId: "d1" },
  projectId: "p-1",
  workspaceId: "ws-1",
  gitSha: "abc123",
};

function controllerWith(storeOverrides: Record<string, unknown> = {}): InternalRunsController {
  const registry = new SourceControlProviderRegistry();
  registry.register(new FakeSourceControlProvider({ installations: [{ providerInstallationId: "inst-1", accountId: "a", accountLogin: "acme", repositories: [] }] }), "fake");
  const store = {
    verifyWorkerIdentity: async (name: string, hash: string) => (name === "w1" && hash === hashToken(TOKEN) ? { name: "w1", trustedLabels: [] } : null),
    getRun: async () => providerRun,
    getProject: async () => ({ workspaceId: "ws-1", archived: false }),
    getProjectBySlug: async () => null,
    getWorkspace: async () => ({ id: "ws-1", archived: false }),
    getProjectRepositoryLink: async () => ({ installationId: "row-1", providerRepositoryId: "100" }),
    getProviderInstallation: async () => ({ id: "row-1", configId: "fake", providerInstallationId: "inst-1", credentialId: null, webhookSecretCredentialId: null, baseUrl: null }),
    ...storeOverrides,
  };
  const ctx = { store, providerRegistry: registry, now: () => 1, secretKey: Buffer.alloc(32, 1) } as unknown as ServiceContext;
  return new InternalRunsController(ctx);
}

describe("internal checkout-credential endpoint", () => {
  it("mints a short-lived token for a valid worker identity + provider run", async () => {
    const res = await controllerWith().checkoutCredential("r1", `Bearer ${TOKEN}`, "w1");
    expect(res.token).toBe("fake-checkout-token-100");
    expect(res.username).toBe("x-access-token");
  });

  it("rejects a missing identity (fail closed)", async () => {
    await expect(controllerWith().checkoutCredential("r1", undefined, undefined)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("rejects a wrong token (fail closed)", async () => {
    await expect(controllerWith().checkoutCredential("r1", "Bearer nope", "w1")).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("404s when the run is not provider-triggered", async () => {
    const ctrl = controllerWith({ getRun: async () => ({ ...providerRun, source: null }) });
    await expect(ctrl.checkoutCredential("r1", `Bearer ${TOKEN}`, "w1")).rejects.toBeInstanceOf(NotFoundException);
  });
});
