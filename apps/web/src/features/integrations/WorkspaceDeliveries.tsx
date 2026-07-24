/**
 * Provider webhook delivery diagnostics. Lists recent deliveries
 * with event type, status, attempts, timestamps, and a redacted error, and lets a
 * workspace admin retry a failed one.
 */
import type { ProviderDeliveryDto } from "@flowwright/api-contract";
import {
  useWorkspaceDeliveriesQuery,
  useRetryDeliveryMutation,
  useReplayDeliveryMutation,
} from "../../shared/lib/query";
import { resolveState } from "../../shared/ui/StateView";
import { DataList } from "../../shared/ui/DataList";
import { Button } from "../../shared/ui/Button";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../i18n/format";

const STATUS_TONE: Record<string, string> = {
  processed: "ok",
  received: "warn",
  skipped: "dim",
  failed: "fail",
};

function DeliveryRow({
  workspaceId,
  d,
}: {
  workspaceId: string;
  d: ProviderDeliveryDto;
}): JSX.Element {
  const { t } = useTranslation("integrations");
  const retry = useRetryDeliveryMutation(workspaceId);
  const replay = useReplayDeliveryMutation(workspaceId);
  const tone = STATUS_TONE[d.status] ?? "dim";
  return (
    <div className="int-row">
      <div className="int-main">
        <div className="int-title">
          {d.eventType}
          <span className="int-provider">{d.provider}</span>
        </div>
        <div className="int-meta">
          <span className={`badge badge--${tone}`}>{d.status}</span>
          <span>{formatDateTime(d.receivedAt)}</span>
          {d.attemptCount > 0 && (
            <span>{t("deliveries.attempts", { count: d.attemptCount })}</span>
          )}
          {d.lastError !== null && (
            <span className="int-err" title={d.lastError}>
              {d.lastError}
            </span>
          )}
        </div>
      </div>
      <div className="int-actions">
        {d.status === "failed" && (
          <Button
            variant="secondary"
            size="sm"
            disabled={retry.isPending}
            onClick={() => retry.mutate(d.id)}
          >
            {t("deliveries.retry")}
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={replay.isPending}
          onClick={() => replay.mutate(d.id)}
        >
          {t("deliveries.replay")}
        </Button>
      </div>
    </div>
  );
}

export function WorkspaceDeliveries({
  workspaceId,
}: {
  workspaceId: string;
}): JSX.Element {
  const { t } = useTranslation("integrations");
  const query = useWorkspaceDeliveriesQuery(workspaceId, true);
  const deliveries = query.data ?? [];
  const state = resolveState({
    isLoading: query.isLoading,
    error: query.error,
    isEmpty: deliveries.length === 0,
    messages: {
      empty: t("deliveries.empty"),
      error: t("deliveries.loadError"),
    },
  });
  const failed = deliveries.filter((d) => d.status === "failed").length;
  return (
    <div className="pd-card">
      <div className="pd-card-head">
        {t("deliveries.recent")}
        {failed > 0 && (
          <span className="badge badge--fail" style={{ marginLeft: 8 }}>
            {t("deliveries.failed", { count: failed })}
          </span>
        )}
      </div>
      <div className="pd-card-body">
        <DataList
          items={deliveries}
          itemKey={(d) => d.id}
          ariaLabel={t("deliveries.label")}
          state={state.kind === "ready" ? undefined : state}
          emptyTitle={t("deliveries.emptyTitle")}
          renderItem={(d) => <DeliveryRow workspaceId={workspaceId} d={d} />}
        />
      </div>
    </div>
  );
}
