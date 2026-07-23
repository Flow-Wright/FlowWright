/**
 * The worker↔server *protocol* version — the semantics of the shared-store
 * contract a worker and the control plane speak: atomic run claim + renewable
 * lease, heartbeat, ordered durable event publication, cancellation, and
 * terminal result. This is distinct from {@link CONTRACT_VERSION}, which versions
 * the HTTP/SSE contract for browser/CLI clients.
 *
 * Bump this when a worker built against one version could mis-handle the shared
 * run/event protocol of a server built against another. The server stamps the
 * version it speaks into the store; a worker reads it and refuses to claim runs
 * when the two are incompatible, so a mixed-version fleet fails loud and visible
 * instead of corrupting run state.
 */
export const WORKER_PROTOCOL_VERSION = 1;

/** Compatible iff the protocol versions match exactly. A single integer that is
 * bumped on any breaking change keeps the rule simple; the helper isolates the
 * policy so it can loosen later (e.g. a compatible range) without touching call
 * sites. */
export function isWorkerProtocolCompatible(theirs: number, ours: number = WORKER_PROTOCOL_VERSION): boolean {
  return theirs === ours;
}
