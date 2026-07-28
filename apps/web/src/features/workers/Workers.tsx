import type { WorkerDto } from "@flowwright/api-contract";
import { useDrainWorkerMutation, useHealthQuery, useRemoveWorkerMutation, useWorkersQuery } from "../../shared/lib/query";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { Button } from "../../shared/ui/Button";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { AnimatedProgressFill } from "../../shared/ui/AnimatedProgressFill";
import { useTranslation } from "react-i18next";
import { WorkerHeartbeat } from "./WorkerHeartbeat";

const STATUS_CLASS: Record<string, string> = {
  online: "online",
  draining: "draining",
  stale: "stale",
  incompatible: "incompatible",
};

export interface WorkersProps {
  variant?: "page" | "embedded";
}

function WorkerTags({ worker }: { worker: WorkerDto }): JSX.Element {
  const { t } = useTranslation("workers");
  const empty = !worker.trusted && worker.trustedLabels.length === 0 && worker.labels.length === 0 && worker.capabilities.length === 0;
  return (
    <div className="workers-tags">
      {worker.trusted && <span className="workers-tag workers-tag--trusted" title={t("trustedTitle")}>{t("trusted")}</span>}
      {worker.trustedLabels.map((label) => <span key={`t-${label}`} className="workers-tag workers-tag--trusted" title={t("trustedLabel")}>{label}</span>)}
      {worker.labels.map((label) => <span key={`l-${label}`} className="workers-tag">{label}</span>)}
      {worker.capabilities.map((capability) => <span key={`c-${capability}`} className="workers-tag workers-tag--cap" title={t("capability")}>{capability}</span>)}
      {worker.proxyStale === true && <span className="workers-tag workers-tag--warn" title={t("proxyStaleTitle")}>{t("proxyStale")}</span>}
      {empty && worker.proxyStale !== true && <span className="workers-empty-value">—</span>}
    </div>
  );
}

function LoadMeter({ worker }: { worker: WorkerDto }): JSX.Element {
  const { t } = useTranslation("workers");
  const loadPct = worker.concurrency > 0 ? Math.min(100, Math.round((worker.active / worker.concurrency) * 100)) : 0;
  return (
    <div className="workers-load" aria-label={t("load", { active: worker.active, capacity: worker.concurrency })}>
      <span className="workers-load-track" aria-hidden="true">
        <AnimatedProgressFill value={loadPct} />
      </span>
      <span className={`workers-load-value ${worker.active === 0 ? "idle" : ""}`}>{worker.active === 0 ? t("idle") : `${worker.active} / ${worker.concurrency}`}</span>
    </div>
  );
}

/** Worker inventory: health, load, labels, and drain/remove controls. */
export function Workers({ variant = "page" }: WorkersProps): JSX.Element {
  const { t } = useTranslation("workers");
  const workersQuery = useWorkersQuery();
  const workers = workersQuery.data ?? [];
  const health = useHealthQuery().data;
  const state = resolveState({
    isLoading: workersQuery.isLoading,
    error: workersQuery.error,
    isEmpty: workers.length === 0,
    messages: { loading: t("loading"), error: t("loadError"), empty: t("empty") },
  });
  const drainWorker = useDrainWorkerMutation();
  const removeWorker = useRemoveWorkerMutation();
  const confirm = useConfirm();

  const online = workers.filter((worker) => worker.status === "online" || worker.status === "draining").length;
  const activeRuns = workers.reduce((total, worker) => total + worker.active, 0);
  const capacity = workers.reduce((total, worker) => total + worker.concurrency, 0);
  const stale = workers.filter((worker) => worker.status === "stale" || worker.status === "incompatible").length;
  const incompatible = workers.filter((worker) => worker.status === "incompatible").length;
  // Distinct build versions across the live fleet — >1 means a rolling upgrade is mid-flight.
  const buildVersions = new Set(workers.filter((w) => w.status !== "stale").map((w) => w.version));
  const skew = incompatible > 0 || buildVersions.size > 1;

  async function drain(worker: WorkerDto): Promise<void> {
    const resuming = worker.status === "draining";
    const ok = await confirm({
      title: resuming ? t("resumeTitle") : t("drainTitle"),
      body: resuming ? t("resumeBody", { host: worker.host }) : t("drainBody", { host: worker.host }),
      confirmLabel: resuming ? t("resume") : t("drain"),
      info: true,
    });
    if (!ok) return;
    try {
      await drainWorker.mutateAsync({ id: worker.id, draining: !resuming });
    } catch {
      // The mutation surfaces permission and network failures through notifications.
    }
  }

  async function remove(worker: WorkerDto): Promise<void> {
    const ok = await confirm({
      title: t("removeTitle"),
      body: t("removeBody", { host: worker.host }),
      confirmLabel: t("remove"),
      danger: true,
    });
    if (!ok) return;
    try {
      await removeWorker.mutateAsync(worker.id);
    } catch {
      // The mutation reports the failure through the app notification store.
    }
  }

  const columns: Column<WorkerDto>[] = [
    {
      key: "worker",
      header: t("columns.worker"),
      primary: true,
      cell: (worker) => (
        <span className="workers-name">
          <span className="workers-host">{worker.host}</span>
          <span className={`workers-status workers-status--${STATUS_CLASS[worker.status] ?? "stale"}`}>
            <i aria-hidden="true" />{worker.status}
          </span>
        </span>
      ),
    },
    { key: "process", header: t("columns.process"), hideBelow: "tablet", cell: (worker) => <span className="workers-process">#{worker.pid} · v{worker.version}</span> },
    { key: "load", header: t("columns.load"), cell: (worker) => <LoadMeter worker={worker} /> },
    { key: "tags", header: t("columns.routing"), cell: (worker) => <WorkerTags worker={worker} /> },
    { key: "seen", header: t("columns.lastSeen"), hideBelow: "tablet", cell: (worker) => <WorkerHeartbeat lastSeen={worker.lastSeen} /> },
  ];

  const rowActions = (worker: WorkerDto): JSX.Element => {
    const drainPending = drainWorker.isPending && drainWorker.variables?.id === worker.id;
    const removePending = removeWorker.isPending && removeWorker.variables === worker.id;
    return (
      <>
        <Button variant="secondary" size="sm" disabled={drainPending} onClick={() => void drain(worker)}>{worker.status === "draining" ? t("resume") : t("drain")}</Button>
        {(worker.status === "stale" || worker.status === "incompatible") && <Button variant="danger" size="sm" disabled={removePending} onClick={() => void remove(worker)}>{t("remove")}</Button>}
      </>
    );
  };

  if (state.kind !== "ready") {
    return <div className={`workers-fleet workers-fleet--${variant}`}><StateView state={state} inline title={t("emptyTitle")} /></div>;
  }

  return (
    <div className={`workers-fleet workers-fleet--${variant}`}>
      <div className="workers-stats" aria-label={t("summary")}>
        <div className="workers-stat workers-stat--online">
          <span className="workers-stat-label">{t("online")}</span>
          <span className="workers-stat-value"><strong>{online}</strong><small>/ {workers.length}</small></span>
        </div>
        <div className="workers-stat workers-stat--active">
          <span className="workers-stat-label">{t("activeRuns")}</span>
          <span className="workers-stat-value"><strong>{activeRuns}</strong></span>
        </div>
        <div className="workers-stat workers-stat--capacity">
          <span className="workers-stat-label">{t("capacity")}</span>
          <span className="workers-stat-value"><strong>{activeRuns}</strong><small>/ {capacity}</small></span>
        </div>
        <div className="workers-stat workers-stat--stale">
          <span className="workers-stat-label">{t("stale")}</span>
          <span className="workers-stat-value"><strong>{stale}</strong></span>
        </div>
      </div>

      {health !== undefined && (
        <div className={`workers-compat ${skew ? "workers-compat--warn" : ""}`} role={skew ? "alert" : undefined}>
          <span className="workers-compat-server">
            {t("compat.server", { protocol: health.serverProtocol, schema: health.schemaVersion })}
            {health.version !== undefined ? ` · ${t("compat.build", { version: health.version })}` : ""}
          </span>
          {incompatible > 0 && <span className="workers-compat-warn">{t("compat.incompatible", { count: incompatible })}</span>}
          {incompatible === 0 && buildVersions.size > 1 && <span className="workers-compat-warn">{t("compat.mixed", { count: buildVersions.size })}</span>}
        </div>
      )}

      <div className="workers-table-wrap">
        <DataTable
          columns={columns}
          rows={workers}
          rowKey={(worker) => worker.id}
          rowHref={(worker) => `/admin/workers/${encodeURIComponent(worker.id)}`}
          rowLabel={(worker) => worker.host}
          rowClassName={(worker) => `workers-status--${STATUS_CLASS[worker.status] ?? "stale"}`}
          rowActions={rowActions}
          ariaLabel={t("registered")}
        />
      </div>

      <p className="workers-note">
        {t("note")}
      </p>
    </div>
  );
}
