/**
 * Fleet-aware scheduling config. The store's claim loop reads two
 * server-owned `meta` keys — the "specialized" label/capability set (whose workers
 * are preserved for work that needs them) and the per-label concurrent-run pool
 * quotas. This stamps them from the server config file so the file stays
 * authoritative; an absent/empty section clears the keys (feature off).
 *
 * Called at boot and on every reload, alongside the other operational knobs.
 */
import type { ServerConfigFile } from "@flowwright/api-contract";
import { META_POOL_QUOTAS, META_SPECIALIZED, type MetaRepository } from "@flowwright/runtime";

export type SchedulingConfig = NonNullable<ServerConfigFile["scheduling"]>;

export function applySchedulingConfig(store: MetaRepository, scheduling: SchedulingConfig | undefined): void {
  const labels = scheduling?.specializedLabels ?? [];
  const capabilities = scheduling?.specializedCapabilities ?? [];
  if (labels.length > 0 || capabilities.length > 0) {
    store.setMeta(META_SPECIALIZED, JSON.stringify({ labels, capabilities }));
  } else {
    store.deleteMeta(META_SPECIALIZED);
  }

  const quotas = scheduling?.poolQuotas ?? {};
  if (Object.keys(quotas).length > 0) {
    store.setMeta(META_POOL_QUOTAS, JSON.stringify(quotas));
  } else {
    store.deleteMeta(META_POOL_QUOTAS);
  }
}
