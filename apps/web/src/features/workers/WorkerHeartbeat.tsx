import { useTranslation } from "react-i18next";
import { formatCompactRelativeTime } from "../../i18n/format";
import { fmtTime } from "../../shared/lib/util";

/** Matches the control-plane threshold: three missed heartbeats at 5 seconds. */
export const WORKER_HEARTBEAT_HEALTHY_MS = 15_000;

export function formatWorkerHeartbeat(
  lastSeen: number,
  healthyLabel: string,
  now = Date.now(),
): string {
  return now - lastSeen <= WORKER_HEARTBEAT_HEALTHY_MS
    ? healthyLabel
    : formatCompactRelativeTime(lastSeen, now);
}

export function WorkerHeartbeat({ lastSeen }: { lastSeen: number }): JSX.Element {
  const { t } = useTranslation("workers");
  return (
    <span className="workers-last-seen" title={fmtTime(lastSeen)}>
      {formatWorkerHeartbeat(lastSeen, t("heartbeat.healthy"))}
    </span>
  );
}
