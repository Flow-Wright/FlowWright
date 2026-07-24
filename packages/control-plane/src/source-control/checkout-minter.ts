/**
 * In-process checkout-credential minter for the embedded server worker pool.
 *
 * The server already holds the provider App key / OAuth secret, so it mints the
 * short-lived read-only token directly. Standalone workers do NOT hold those
 * secrets — they fetch the token from the server over HTTP instead (see the
 * internal checkout endpoint), which is what keeps App keys off workers.
 */
import type { RunRow, RunStore } from "@flowwright/runtime";
import type { CheckoutMinter } from "../worker.js";
import { resolveInstallationAuth } from "./installation-auth.js";
import type { SourceControlProviderRegistry } from "./provider-adapter.js";

export function createLocalCheckoutMinter(deps: {
  store: RunStore;
  providerRegistry: SourceControlProviderRegistry;
  secretKey?: Buffer;
  now?: () => number;
}): CheckoutMinter {
  const now = deps.now ?? (() => Date.now());
  return async (run: RunRow) => {
    if (run.source === null || run.projectId === null || !deps.providerRegistry.has(run.source.configId)) return null;
    const link = await deps.store.getProjectRepositoryLink(run.projectId);
    const installation = link !== null ? await deps.store.getProviderInstallation(link.installationId) : null;
    if (installation === null) return null;
    const auth = await resolveInstallationAuth(
      { store: deps.store, providerRegistry: deps.providerRegistry, ...(deps.secretKey !== undefined ? { secretKey: deps.secretKey } : {}), now },
      installation,
    );
    const cred = await deps.providerRegistry.get(run.source.configId).createCheckoutCredential({
      installationId: installation.providerInstallationId,
      repositoryId: run.source.repositoryId,
      ...(run.gitSha !== null ? { sha: run.gitSha } : {}),
      auth,
    });
    return { token: cred.token, ...(cred.username !== undefined ? { username: cred.username } : {}) };
  };
}
