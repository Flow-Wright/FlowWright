/** Per-worker detail: facts + live status, drain/resume/remove, and recent runs. */
import type { RunSummaryDto, WorkerDto } from "@flowwright/api-contract";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Check, Trash2 } from "lucide-react";
import { useDrainWorkerMutation, useRemoveWorkerMutation, useWorkerQuery } from "../../shared/lib/query";
import { fmtAgo, fmtDur, fmtTime } from "../../shared/lib/util";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { EmptyState } from "../../shared/ui/EmptyState";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { AnimatedProgressFill } from "../../shared/ui/AnimatedProgressFill";
import { StatusText } from "../../shared/ui/Pill";
import { useTranslation } from "react-i18next";
import { WorkerHeartbeat } from "./WorkerHeartbeat";
import "../../styles/admin.css";

const STATUS_CLASS: Record<string, string> = {
  online: "online",
  draining: "draining",
  stale: "stale",
  incompatible: "incompatible",
};

function RoutingTags({ worker, compact = false }: { worker: WorkerDto; compact?: boolean }): JSX.Element {
  const { t } = useTranslation("workers");
  return (
    <div className={compact ? "wd-compact-tags" : "wd-routing-groups"}>
      {!compact && <span className="wd-routing-label">{t("detail.labels")}</span>}
      <div className="workers-tags">
        {worker.trustedLabels.map((label) => <span key={`trusted-${label}`} className="workers-tag workers-tag--trusted" title={t("trustedLabel")}>{label}</span>)}
        {worker.labels.map((label) => <span key={label} className="workers-tag">{label}</span>)}
        {!compact && worker.trustedLabels.length === 0 && worker.labels.length === 0 && <span className="workers-empty-value">—</span>}
      </div>
      {!compact && <span className="wd-routing-label">{t("detail.capabilities")}</span>}
      <div className="workers-tags">
        {worker.capabilities.map((capability) => <span key={capability} className="workers-tag workers-tag--cap" title={t("capability")}>{capability}</span>)}
        {!compact && worker.capabilities.length === 0 && <span className="workers-empty-value">—</span>}
      </div>
      {compact && worker.trusted && <span className="workers-tag workers-tag--trusted">{t("trusted")}</span>}
    </div>
  );
}

function LoadCard({ worker, mobile = false }: { worker: WorkerDto; mobile?: boolean }): JSX.Element {
  const { t } = useTranslation("workers");
  const pct = worker.concurrency > 0 ? Math.min(100, Math.round((worker.active / worker.concurrency) * 100)) : 0;
  const available = Math.max(0, worker.availableSlots);
  return (
    <section className={`wd-card wd-load-card ${mobile ? "wd-load-card--mobile" : ""}`} aria-label={t("detail.workerLoad")}>
      {!mobile && <h2 className="wd-card-title">{t("detail.load")}</h2>}
      <div className="wd-load-value"><strong>{worker.active}</strong><span>/ {worker.concurrency} {mobile ? t("detail.slotsInUse") : ""}</span></div>
      <div className="wd-load-track" aria-label={t("load", { active: worker.active, capacity: worker.concurrency })}><AnimatedProgressFill value={pct} /></div>
      {mobile ? <RoutingTags worker={worker} compact /> : <p>{t("detail.available", { count: available })}</p>}
    </section>
  );
}

function RecentRun({ run }: { run: RunSummaryDto }): JSX.Element {
  const when = fmtAgo(run.finishedAt ?? run.startedAt);
  return (
    <Link className="wd-run-row" to={`/runs/${encodeURIComponent(run.id)}`}>
      <StatusText status={run.status} />
      <span className="wd-run-name">{run.pipeline}</span>
      <span className="wd-run-branch">{run.gitBranch ?? "—"}</span>
      <span className="wd-run-duration">{fmtDur(run.durationMs)}</span>
      <span className="wd-run-when">{when}</span>
      <span className="wd-run-mobile-meta">{run.gitBranch ?? "—"} · {when}</span>
    </Link>
  );
}

export function WorkerDetailPage(): JSX.Element {
  const { t } = useTranslation("workers");
  const { workerId = "" } = useParams();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const workerQuery = useWorkerQuery(workerId);
  const drainWorker = useDrainWorkerMutation();
  const removeWorker = useRemoveWorkerMutation();

  const state = resolveState({
    isLoading: workerQuery.isLoading,
    error: workerQuery.error,
    messages: { loading: t("detail.loading"), error: t("detail.loadError"), notFound: t("detail.notFound"), forbidden: t("detail.forbidden") },
  });

  if (state.kind !== "ready" || workerQuery.data === undefined) {
    return (
      <div className="worker-detail">
        <Link className="wd-back" to="/admin/workers"><ArrowLeft className="icon" aria-hidden="true" />{t("title")}</Link>
        <StateView state={state} inline />
      </div>
    );
  }

  const { worker, runs } = workerQuery.data;
  const statusClass = STATUS_CLASS[worker.status] ?? "stale";
  const drainPending = drainWorker.isPending && drainWorker.variables?.id === worker.id;
  const removePending = removeWorker.isPending && removeWorker.variables === worker.id;

  async function changeDrainState(): Promise<void> {
    const resuming = worker.status === "draining";
    const ok = await confirm({
      title: resuming ? t("resumeTitle") : t("drainTitle"),
      body: resuming ? t("resumeBody", { host: worker.host }) : t("drainBody", { host: worker.host }),
      confirmLabel: resuming ? t("resume") : t("drain"),
      info: true,
    });
    if (!ok) return;
    drainWorker.mutate({ id: worker.id, draining: !resuming });
  }

  async function remove(): Promise<void> {
    const ok = await confirm({
      title: t("removeTitle"),
      body: t("detail.removeBody", { host: worker.host }),
      confirmLabel: t("remove"),
      danger: true,
    });
    if (!ok) return;
    removeWorker.mutate(worker.id, { onSuccess: () => navigate("/admin/workers") });
  }

  return (
    <div className={`worker-detail workers-status--${statusClass}`}>
      <Link className="wd-back" to="/admin/workers"><ArrowLeft className="icon" aria-hidden="true" />{t("title")}</Link>

      <header className="wd-head">
        <span className={`workers-status workers-status--${statusClass}`}>
          <i aria-hidden="true" />{worker.status}
        </span>
        <h1>{worker.host}</h1>
        <div className="wd-actions">
          <button type="button" className="wd-action" disabled={drainPending} onClick={() => void changeDrainState()}>{worker.status === "draining" ? t("resume") : t("drain")}</button>
          {worker.status === "stale" && <button type="button" className="wd-action wd-action--danger" disabled={removePending} onClick={() => void remove()}><Trash2 className="icon" aria-hidden="true" />{t("remove")}</button>}
        </div>
      </header>
      <p className="wd-id">{worker.id}</p>

      <LoadCard worker={worker} mobile />

      <div className="wd-grid">
        <div className="wd-main">
          <section className="wd-section">
            <h2 className="wd-section-title">{t("detail.details")}</h2>
            <div className="wd-card wd-details-card">
              <div className="wd-detail-row"><span>{t("detail.version")}</span><strong className="wd-desktop-value">{worker.version}</strong><strong className="wd-mobile-value">{worker.version} · v{worker.protocol}</strong></div>
              <div className="wd-detail-row wd-detail-protocol"><span>{t("detail.protocol")}</span><strong>v{worker.protocol}</strong></div>
              <div className="wd-detail-row"><span>{t("detail.identity")}</span><strong>{worker.identity ?? "—"}</strong></div>
              <div className="wd-detail-row"><span>{t("detail.hostPid")}</span><strong>{worker.pid}</strong></div>
              <div className="wd-detail-row wd-detail-started"><span>{t("detail.started")}</span><strong>{fmtTime(worker.startedAt)}</strong></div>
              <div className="wd-detail-row"><span>{t("detail.lastSeen")}</span><strong><WorkerHeartbeat lastSeen={worker.lastSeen} /></strong></div>
            </div>
          </section>

          <section className="wd-section wd-runs-section">
            <h2 className="wd-section-title">{t("detail.recentRuns")} <span>{runs.length}</span></h2>
            {runs.length === 0 ? (
              <div className="wd-card"><EmptyState size="compact" title={t("detail.noRuns")} description={t("detail.noRunsDescription")} /></div>
            ) : (
              <div className="wd-runs-card">
                <div className="wd-runs-head"><span>{t("detail.run")}</span><span>{t("detail.branch")}</span><span>{t("detail.duration")}</span><span>{t("detail.when")}</span></div>
                {runs.map((run) => <RecentRun key={run.id} run={run} />)}
              </div>
            )}
          </section>
        </div>

        <aside className="wd-side" aria-label={t("detail.sideLabel")}>
          <LoadCard worker={worker} />
          <section className="wd-card wd-routing-card">
            <h2 className="wd-card-title">{t("detail.routing")}</h2>
            <div className="wd-routing-body">
              <RoutingTags worker={worker} />
              <div className="wd-trusted"><span>{t("detail.trusted")}</span><strong className={worker.trusted ? "yes" : "no"}>{worker.trusted && <Check className="icon" aria-hidden="true" />}{worker.trusted ? t("detail.yes") : t("detail.no")}</strong></div>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
