/**
 * Operator dashboard — the signed-in landing view at `/`.
 *
 * Everything here is backed by real control-plane data: the headline metrics
 * (success rate, avg/p95 duration, 24h throughput) come from the server's
 * time-window aggregate `GET /api/metrics/summary`; active/recent runs, the queue,
 * the worker fleet, and projects come from their existing endpoints. The
 * per-project health sparkline is derived from the loaded recent-runs window.
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import type { CapacityState, QueueStatsDto, RunSummaryDto } from "@flowwright/api-contract";
import { GitBranch, Play, X } from "lucide-react";
import { useCancelRunMutation, useMeQuery, useMetricsSummaryQuery, useProjectsQuery, useQueueQuery, useRunsQuery, useTriggerRunMutation, useWorkersQuery } from "../../shared/lib/query";
import { fmtAgo, fmtDur, fmtTime, runIdLabel, tailTrunc } from "../../shared/lib/util";
import { Dot, StatusText } from "../../shared/ui/Pill";
import { runStatusFilterOptions, statusMeta } from "../../shared/ui/status";
import { Select } from "../../shared/ui/Select";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { Button } from "../../shared/ui/Button";
import { CountUp } from "../../shared/ui/CountUp";
import { PageHeader } from "../../shared/ui/PageHeader";
import { FilterBar } from "../../shared/ui/FilterBar";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Modal } from "../../shared/ui/Modal";
import { AnimatedProgressFill } from "../../shared/ui/AnimatedProgressFill";
import { useTranslation } from "react-i18next";

const TRIG_KEYS = { schedule: "triggers.schedule", "webhook:github": "triggers.github", cli: "triggers.cli", manual: "triggers.manual" } as const;

/** Cancel control for a queued run (the cancel mutation is keyed per run id). */
function CancelQueuedButton({ runId }: { runId: string }): JSX.Element {
  const { t } = useTranslation("dashboard");
  const cancel = useCancelRunMutation(runId);
  const confirm = useConfirm();
  const onCancel = async (): Promise<void> => {
    const ok = await confirm({ title: t("cancel.title"), body: t("cancel.body", { runId }), confirmLabel: t("cancel.confirm"), cancelLabel: t("cancel.keep"), danger: true });
    if (ok) cancel.mutate();
  };
  return (
    <Button
      variant="danger"
      size="sm"
      loading={cancel.isPending}
      onClick={() => void onCancel()}
      title={t("cancel.confirm")}
      aria-label={cancel.isPending ? t("cancel.cancelling") : undefined}
    >
      {!cancel.isPending && <X className="icon" aria-hidden="true" />}
      {t("cancel.button")}
    </Button>
  );
}

/**
 * Queue capacity warning. The server's `/api/queue` already classifies
 * every queued run by capacity state; this surfaces the unclaimable ones
 * so an operator can tell "no compatible worker" (a routing/fleet problem) from
 * "compatible workers are saturated" (just add capacity) — and from a healthy
 * queue that is simply draining. Renders nothing when every queued run is `ready`.
 */
export function QueueCapacityBanner({ byCapacityState }: { byCapacityState: QueueStatsDto["byCapacityState"] }): JSX.Element | null {
  const { t } = useTranslation("dashboard");
  if (!byCapacityState) return null;
  const n = (s: CapacityState): number => byCapacityState[s] ?? 0;
  const blocked = n("blocked_no_worker") + n("blocked_incompatible") + n("blocked_draining");
  const saturated = n("waiting_capacity");
  if (blocked + saturated === 0) return null;

  const lines: string[] = [];
  if (n("blocked_no_worker") > 0) lines.push(t("capacity.noWorker", { count: n("blocked_no_worker") }));
  if (n("blocked_incompatible") > 0) lines.push(t("capacity.incompatible", { count: n("blocked_incompatible") }));
  if (n("blocked_draining") > 0) lines.push(t("capacity.draining", { count: n("blocked_draining") }));
  if (saturated > 0) lines.push(t("capacity.saturated", { count: saturated }));

  // Blocked runs can never be claimed by the current fleet (red); saturation is a
  // transient backlog (amber).
  return (
    <div className={`banner ${blocked > 0 ? "fail" : "warn"}`}>
      <b>{blocked > 0 ? t("capacity.blockedTitle") : t("capacity.waitingTitle")}</b>
      <ul>{lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
    </div>
  );
}

/** CSS-only success-rate donut (conic-gradient ring around a panel-colored hole). */
function Donut({ rate }: { rate: number | null }): JSX.Element {
  const pct = rate ?? 0;
  return (
    <div className="dash-donut" style={{ background: `conic-gradient(var(--accent) 0 ${pct}%, var(--sg-hair) 0)` }} role="img" aria-label={rate === null ? "—" : `${rate}%`}>
      <div className="dash-donut-hole">{rate === null ? "—" : `${rate}%`}</div>
    </div>
  );
}

export function DashboardPage(): JSX.Element {
  const { t } = useTranslation("dashboard");
  const runsQuery = useRunsQuery(true);
  const runs = runsQuery.data ?? [];
  const queue = useQueueQuery().data;
  const workers = useWorkersQuery().data ?? [];
  const projects = useProjectsQuery().data ?? [];
  const triggerRun = useTriggerRunMutation();
  // Headline metrics come from the server's time-window aggregate (true 7d/24h).
  const summary = useMetricsSummaryQuery().data;
  const windowDays = summary?.windowDays ?? 7;
  const me = useMeQuery().data;

  // Throughput + donut legend derive from the 14-day daily buckets (absent on older servers).
  const daily = summary?.daily ?? [];
  const half = Math.floor(daily.length / 2);
  const recent7 = daily.slice(half);
  const prior7 = daily.slice(0, half);
  const sum = (rows: typeof daily, k: "total" | "success" | "failed"): number => rows.reduce((n, d) => n + d[k], 0);
  const throughput14 = sum(daily, "total");
  const throughputDelta = sum(prior7, "total") > 0 ? Math.round(((sum(recent7, "total") - sum(prior7, "total")) / sum(prior7, "total")) * 100) : null;
  const rateOf = (rows: typeof daily): number | null => {
    const decided = sum(rows, "success") + sum(rows, "failed");
    return decided > 0 ? Math.round((sum(rows, "success") / decided) * 100) : null;
  };
  const priorRate = rateOf(prior7);
  const ratePts = summary?.successRate != null && priorRate !== null ? summary.successRate - priorRate : null;
  const maxDay = Math.max(...daily.map((d) => d.total), 1);

  // Client-side filters over the loaded runs (the stat strip stays the server-wide
  // 7d summary; the lists, active-now, and health rail react to these).
  const [project, setProject] = useState("");
  const [branch, setBranch] = useState("");
  const [status, setStatus] = useState("");
  // Run-picker modal state for when no project filter is active.
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickProject, setPickProject] = useState("");
  const statusOptions = [{ value: "", label: t("filters.anyStatus") }, ...runStatusFilterOptions(t)];
  const matchRun = (r: RunSummaryDto): boolean =>
    (project === "" || r.projectId === project) &&
    (branch === "" || r.gitBranch === branch) &&
    (status === "" || r.status === status);
  const filtered = runs.filter(matchRun);
  const anyFilter = project !== "" || branch !== "" || status !== "";

  const projectOpts = [
    { value: "", label: t("filters.allProjects") },
    ...projects.map((p) => ({ value: p.id, label: p.name, dot: statusMeta(p.lastRun?.status ?? "success").color })),
  ];
  const branchOpts = [
    { value: "", label: t("filters.allBranches") },
    ...[...new Set(runs.map((r) => r.gitBranch).filter((b): b is string => b !== null))].sort().map((b) => ({ value: b })),
  ];

  const running = filtered.filter((r) => r.status === "running");
  const queued = filtered.filter((r) => r.status === "queued");
  const onlineWorkers = workers.filter((w) => w.status === "online" || w.status === "draining");

  // Group the (filtered) runs by project for the health rail.
  const byProject = new Map<string, RunSummaryDto[]>();
  for (const r of filtered) {
    if (r.projectId === null) continue;
    const list = byProject.get(r.projectId) ?? [];
    list.push(r);
    byProject.set(r.projectId, list);
  }

  const state = resolveState({
    isLoading: runsQuery.isLoading,
    error: runsQuery.error,
    messages: { loading: t("loading"), error: t("loadError") },
  });
  if (state.kind !== "ready") return <div className="dash"><PageHeader title={t("title")} /><StateView state={state} inline /></div>;

  const triggerLabel = (r: RunSummaryDto): string => {
    if (!r.triggeredBy) return "—";
    const key = TRIG_KEYS[r.triggeredBy as keyof typeof TRIG_KEYS];
    return key !== undefined ? t(key) : r.triggeredBy;
  };

  const recentColumns: Column<RunSummaryDto>[] = [
    { key: "status", header: t("columns.status"), cell: (r) => <StatusText status={r.status} /> },
    { key: "run", header: t("columns.run"), primary: true, cell: (r) => <span className="run-id">{runIdLabel(r)}</span> },
    { key: "pipeline", header: t("columns.pipeline"), cell: (r) => <span className="dt-title">{r.pipeline}</span> },
    { key: "branch", header: t("columns.branch"), hideBelow: "tablet", cell: (r) => <span className="proj-sub">{r.gitBranch ?? "—"}</span> },
    { key: "trig", header: t("columns.trigger"), hideBelow: "tablet", cell: (r) => <span className="proj-sub">{triggerLabel(r)}</span> },
    { key: "started", header: t("columns.started"), hideBelow: "tablet", cell: (r) => <span className="proj-sub" title={fmtTime(r.startedAt)}>{fmtAgo(r.startedAt)}</span> },
    { key: "dur", header: t("columns.duration"), align: "end", cell: (r) => <span className="gdur">{fmtDur(r.durationMs)}</span> },
    { key: "wkr", header: t("columns.worker"), hideBelow: "tablet", cell: (r) => r.workerId ? <span className="proj-sub" title={r.workerId}>{tailTrunc(r.workerId)}</span> : <span className="proj-sub">—</span> },
  ];

  return (
    <div className="dash">
      <PageHeader
        title={me?.name ? t(`greeting.${new Date().getHours() < 12 ? "morning" : new Date().getHours() < 18 ? "afternoon" : "evening"}`, { name: me.name.split(" ")[0] }) : t("title")}
        subtitle={anyFilter ? t("header.filtered", { filtered: filtered.length, total: runs.length, count: filtered.length }) : t("header.window", { projects: projects.length, count: windowDays })}
        actions={
          <Button
            variant="primary"
            disabled={triggerRun.isPending}
            onClick={() => {
              if (project !== "") {
                triggerRun.mutate(project);
              } else {
                setPickProject("");
                setPickerOpen(true);
              }
            }}
          >
            <Play className="icon" aria-hidden="true" /> {t("header.run")}
          </Button>
        }
      />
      <FilterBar>
        <div className="sel-slot"><Select label={t("filters.project")} ariaLabel={t("filters.projectLabel")} placeholder={t("filters.allProjects")} searchable options={projectOpts} value={project} onChange={setProject} /></div>
        <div className="sel-slot"><Select label={t("filters.branch")} ariaLabel={t("filters.branchLabel")} placeholder={t("filters.allBranches")} searchable options={branchOpts} value={branch} onChange={setBranch} /></div>
        <div className="sel-slot sel-slot-sm"><Select label={t("filters.status")} ariaLabel={t("filters.statusLabel")} placeholder={t("filters.anyStatus")} options={statusOptions} value={status} onChange={setStatus} /></div>
      </FilterBar>

      {/* Headline metrics from GET /api/metrics/summary (server-side SQL windows). */}
      <div className="dash-hero">
        <div className="fcard dash-hero-card">
          <div className="dash-hero-head">
            <span className="dash-hero-title">{t("hero.throughput")}</span>
            <span className="dash-hero-window">{t("hero.days", { count: daily.length || 14 })}</span>
          </div>
          <div className="dash-hero-big">
            <span className="dash-hero-num">{daily.length > 0 ? <CountUp value={throughput14} /> : summary?.runs24h == null ? "—" : <CountUp value={summary.runs24h} />}</span>
            {throughputDelta !== null && (
              <span className={`dash-delta ${throughputDelta >= 0 ? "up" : "down"}`}>{throughputDelta >= 0 ? "▲" : "▼"} {t("hero.vsPrior", { value: Math.abs(throughputDelta) })}</span>
            )}
          </div>
          {daily.length > 0 && (
            <div className="dash-bars" aria-hidden="true">
              {daily.map((d, i) => (
                <span key={d.dayStartMs} className={i >= half ? "cur" : ""} style={{ height: `${Math.max(6, Math.round((d.total / maxDay) * 100))}%` }} title={`${d.total}`} />
              ))}
            </div>
          )}
        </div>

        <div className="fcard dash-hero-card">
          <div className="dash-hero-head"><span className="dash-hero-title">{t("hero.successRate")}</span></div>
          <div className="dash-donut-row">
            <Donut rate={summary?.successRate ?? null} />
            <div className="dash-legend">
              <span><i className="ok" /> {t("hero.passed", { count: sum(recent7, "success") })}</span>
              <span><i className="dim" /> {t("hero.failed", { count: sum(recent7, "failed") })}</span>
              {ratePts !== null && ratePts !== 0 && (
                <span className={`dash-delta ${ratePts > 0 ? "up" : "down"}`}>{ratePts > 0 ? "▲" : "▼"} {t("hero.pts", { count: Math.abs(ratePts) })}</span>
              )}
            </div>
          </div>
        </div>

        <div className="dash-hero-stack">
          <div className="fcard dash-hero-mini">
            <div className="k">{t("hero.avgDuration")}</div>
            <div className="v">
              {summary?.avgDurationMs == null ? "—" : fmtDur(summary.avgDurationMs)}
              {summary?.p95DurationMs != null && <span className="sub">{t("hero.p95", { value: fmtDur(summary.p95DurationMs) })}</span>}
            </div>
          </div>
          <div className={`fcard dash-hero-mini${queue != null && queue.queued > 0 ? " warn" : ""}`}>
            <div className="k">{t("hero.queueDepth")}</div>
            <div className="v">
              {queue == null ? "—" : <CountUp value={queue.queued} />}
              {queue != null && <span className="sub">{t("hero.queueRunning", { count: queue.running })}{queue.byCapacityState != null && (queue.byCapacityState.waiting_capacity ?? 0) > 0 ? ` · ${t("hero.waitingCapacity")}` : ""}</span>}
            </div>
          </div>
        </div>
      </div>

      <QueueCapacityBanner byCapacityState={queue?.byCapacityState} />

      <div className="dash-cols">
        <div className="dash-main">
          <div className="section-title">{t("active")}</div>
          {running.length === 0 && queued.length === 0 ? (
            <div className="fcard dash-empty">{t("nothingRunning")}</div>
          ) : (
            <>
              {running.map((r) => (
                <Link key={r.id} to={`/runs/${encodeURIComponent(r.id)}`} className="dash-run-active">
                  <span className="dash-live-dot" aria-hidden="true" />
                  <span className="dash-run-name">{r.pipeline}</span>
                  {r.gitBranch && <span className="badge"><GitBranch className="icon-inline" aria-hidden="true" /> {r.gitBranch}</span>}
                  <span className="proj-sub">{triggerLabel(r)}</span>
                  <span className="dash-run-meta">{t("runningMeta", { duration: fmtDur(r.durationMs) })}</span>
                  {r.workerId && <span className="proj-sub">{r.workerId}</span>}
                  <div className="dash-run-bar"><div /></div>
                </Link>
              ))}
              {queued.map((r) => (
                <div key={r.id} className="dash-run-queued">
                  <span className="dot queued" />
                  <Link to={`/runs/${encodeURIComponent(r.id)}`} className="dash-run-name">{r.pipeline}</Link>
                  {r.gitBranch && <span className="badge"><GitBranch className="icon-inline" aria-hidden="true" /> {r.gitBranch}</span>}
                  <span className="proj-sub">{triggerLabel(r)}</span>
                  <span className="dash-run-meta amber">{t("statuses.queued")}</span>
                  <CancelQueuedButton runId={r.id} />
                </div>
              ))}
            </>
          )}

          <div className="section-title">{t("recent")}</div>
          <div className="fcard dash-runs" style={{ padding: filtered.length === 0 ? undefined : 0 }}>
            <DataTable
              columns={recentColumns}
              rows={filtered.slice(0, 12)}
              rowKey={(r) => r.id}
              rowHref={(r) => `/runs/${encodeURIComponent(r.id)}`}
              rowLabel={(r) => `${r.pipeline} ${runIdLabel(r)}`}
              ariaLabel={t("recent")}
              state={filtered.length === 0 ? resolveState({ isLoading: false, error: null, isEmpty: true, isFiltered: anyFilter, messages: { empty: t("noRuns"), noMatch: t("noRunsMatch") } }) : undefined}
            />
          </div>
        </div>

        <div className="dash-rail">
          <div className="fcard" style={{ padding: 0 }}>
            <div className="dash-rail-head">{t("projectHealth")}</div>
            {projects.length === 0 && <div className="dash-rail-empty">{t("noProjects")}</div>}
            {projects.filter((p) => project === "" || p.id === project).map((p) => {
              const pr = byProject.get(p.id) ?? [];
              const dec = pr.filter((r) => r.status === "success" || r.status === "failed");
              const rate = dec.length > 0 ? Math.round((dec.filter((r) => r.status === "success").length / dec.length) * 100) : null;
              return (
                <Link key={p.id} to={`/projects/${encodeURIComponent(p.id)}`} className="dash-health-row">
                  <Dot status={p.lastRun?.status ?? ""} />
                  <span className="dash-health-name">{p.name}</span>
                  <span className="dash-health-track" aria-hidden="true">
                    {rate !== null && <AnimatedProgressFill value={rate} className={rate >= 90 ? "ok" : rate < 70 ? "warn" : undefined} />}
                  </span>
                  <span className="dash-health-rate">{rate === null ? "—" : `${rate}%`}</span>
                </Link>
              );
            })}
          </div>

          <div className="fcard" style={{ padding: 0 }}>
            <div className="dash-rail-head">
              {t("workers")} <span className="lime">{t("workersOnline", { online: onlineWorkers.length, total: workers.length })}</span>
            </div>
            {workers.length === 0 && <div className="dash-rail-empty">{t("noWorkers")}</div>}
            {workers.map((w) => {
              const load = w.concurrency > 0 ? Math.round((w.active / w.concurrency) * 100) : 0;
              const off = w.status === "stale" || w.status === "incompatible";
              return (
                <Link key={w.id} to={`/workers/${encodeURIComponent(w.id)}`} className={`dash-worker-row${off ? " dash-worker-row--off" : ""}`}>
                  <Dot status={off ? "" : w.status === "draining" ? "queued" : "success"} />
                  <div className="dash-worker-body">
                    <div className="dash-worker-name">{w.host} <span className="proj-sub">· {w.labels[0] ?? w.id}</span></div>
                    <div className="dash-worker-track"><AnimatedProgressFill value={load} className={w.active > 0 ? "lime" : undefined} /></div>
                  </div>
                  <span className="proj-sub">{off ? t("statuses.offline") : w.active > 0 ? t("activeRuns", { count: w.active }) : t("statuses.idle")}</span>
                </Link>
              );
            })}
          </div>
        </div>
      </div>

      {pickerOpen && (
        <Modal labelledBy="dash-run-title" onClose={() => setPickerOpen(false)}>
          <form
            className="fmodal"
            onSubmit={(e) => {
              e.preventDefault();
              if (pickProject === "") return;
              triggerRun.mutate(pickProject, { onSuccess: () => setPickerOpen(false) });
            }}
          >
            <div className="fmodal-head">
              <span className="fmodal-glyph" aria-hidden="true"><Play className="icon" /></span>
              <h3 className="fmodal-title" id="dash-run-title">{t("runDialog.title")}</h3>
              <button type="button" className="fmodal-x" aria-label={t("actions.close", { ns: "common" })} onClick={() => setPickerOpen(false)}>
                <X className="icon" aria-hidden="true" />
              </button>
            </div>
            <div className="fmodal-body">
              <div className="pd-field">
                <label id="dash-run-project-label">{t("runDialog.projectLabel")}</label>
                <Select
                  searchable
                  ariaLabel={t("runDialog.projectLabel")}
                  placeholder={t("runDialog.projectPlaceholder")}
                  options={projects.map((p) => ({ value: p.id, label: p.name, dot: statusMeta(p.lastRun?.status ?? "success").color }))}
                  value={pickProject}
                  onChange={setPickProject}
                />
              </div>
              <p className="fmodal-note" id="dash-run-hint">{t("runDialog.hint")}</p>
            </div>
            <div className="fmodal-foot">
              <Button variant="secondary" onClick={() => setPickerOpen(false)}>{t("actions.cancel", { ns: "common" })}</Button>
              <Button variant="primary" type="submit" disabled={pickProject === "" || triggerRun.isPending} aria-describedby="dash-run-hint">
                <Play className="icon" aria-hidden="true" /> {t("runDialog.start")}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
