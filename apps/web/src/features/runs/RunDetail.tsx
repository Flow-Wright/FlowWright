import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import type { RunDetailDto, RunEventDto } from "@flowwright/api-contract";
import { Ban, Copy, Cpu, Download, GitBranch, GitCompare, RotateCcw, X, Zap } from "lucide-react";
import { artifactDownloadUrl, artifactsArchiveUrl, fetchFullStageLog, logsDownloadUrl, openRunEvents } from "../../shared/lib/api";
import { useArtifactsQuery, useCancelRunMutation, useProjectQuery, useReplayRunMutation, useRetryRunMutation, useRunEventsQuery, useRunQuery, useTestResultsQuery } from "../../shared/lib/query";
import { capTail, fmtAgo, fmtBytes, fmtDur, fmtTimeZ, fmtTrigger, isTerminal, runIdLabel } from "../../shared/lib/util";
import { useOptionalWorkspace } from "../../shared/lib/workspace-context";
import { useNotificationStore } from "../../shared/lib/notifications";
import { TriggerActor } from "../../shared/ui/TriggerActor";
import { Dot, StatusText } from "../../shared/ui/Pill";
import { Button } from "../../shared/ui/Button";
import { DataTable } from "../../shared/ui/DataTable";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Breadcrumbs } from "../../layout/Breadcrumbs";
import { WatchButton } from "../notifications/WatchButton";
import { useTranslation } from "react-i18next";

// Cap the in-memory live-log buffer so a long, noisy run never grows React
// state without bound. The full text remains downloadable once terminal.
const MAX_LIVE_LOG = 512 * 1024;
export const LIVE_LOG_FLUSH_MS = 50;

export function createLogBatcher(onFlush: (chunk: string) => void, delay = LIVE_LOG_FLUSH_MS): { push(chunk: string): void; dispose(): void } {
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = (): void => {
    timer = undefined;
    const chunk = pending;
    pending = "";
    if (chunk !== "") onFlush(chunk);
  };
  return {
    push(chunk) { pending += chunk; timer ??= setTimeout(flush, delay); },
    dispose() { if (timer !== undefined) clearTimeout(timer); timer = undefined; pending = ""; },
  };
}

// Render only the visible rows of a large log so a multi-thousand-line log
// scrolls smoothly instead of mounting every line.
const LINE_H = 18; // must match .log-row CSS height/line-height
const VIRTUAL_THRESHOLD = 500; // small logs render as a plain <pre>
const OVERSCAN = 12;

/** The slice of line indices to render for a scroll position + viewport. Pure,
 * so the windowing math is unit-testable without layout. */
export function visibleRange(scrollTop: number, viewportH: number, total: number): { start: number; end: number } {
  const start = Math.max(0, Math.floor(scrollTop / LINE_H) - OVERSCAN);
  const end = Math.min(total, Math.ceil((scrollTop + viewportH) / LINE_H) + OVERSCAN);
  return { start, end };
}

// Above this many chars a single line is collapsed to a preview (some tools dump
// a whole minified bundle on one line inside a stack trace).
const MAX_LINE = 2000;
// Flags a line as a failure so it can be highlighted and jumped to.
const ERR_LINE = /(^|\s)(×|✗|FAIL\b|Failed Tests)|Error:|\bfailed\b/;
const isErrLine = (l: string): boolean => ERR_LINE.test(l);

// A leading executor timestamp like "[17:02:11]" — the permalink handle.
const TS_PREFIX = /^\[(\d\d:\d\d:\d\d)\]/;

/** Full absolute datetime (display zone) for a log line's [HH:MM:SS], anchored
 * on the run's start date. */
export function logTsTitle(baseMs: number, hms: string): string {
  const [h, m, s] = hms.split(":").map(Number) as [number, number, number];
  const d = new Date(baseMs);
  d.setHours(h, m, s, 0);
  return fmtTimeZ(d.getTime());
}

/** One log line: highlights failures and collapses absurdly long lines. In the
 * virtualized view `fixed` keeps the row one line tall (expanding would break the
 * fixed-height windowing). A leading [HH:MM:SS] becomes a permalink anchor. */
function LogLine({ text, fixed, href, baseMs }: { text: string; fixed?: boolean; href?: string | undefined; baseMs?: number | undefined }): JSX.Element {
  const [open, setOpen] = useState(false);
  const cls = `log-line${isErrLine(text) ? " err" : ""}`;
  if (text.length <= MAX_LINE) {
    const m = href !== undefined ? TS_PREFIX.exec(text) : null;
    if (m) {
      return (
        <div className={cls}>
          <a className="log-ts" href={href} title={baseMs !== undefined ? logTsTitle(baseMs, m[1]!) : undefined}>{m[0]}</a>
          {text.slice(m[0].length)}
        </div>
      );
    }
    return <div className={cls}>{text === "" ? " " : text}</div>;
  }
  if (fixed) {
    // ponytail: virtual rows stay collapsed (no inline expand) to keep row height fixed.
    return <div className={cls} title={text}>{text.slice(0, 400)}<span className="log-more"> … [{fmtBytes(text.length)}]</span></div>;
  }
  return (
    <div className={cls}>
      {open ? text : text.slice(0, 400)}
      <button type="button" className="log-more" onClick={() => setOpen((v) => !v)}>
        {open ? " ▴ collapse" : ` ▸ [${fmtBytes(text.length)} · expand]`}
      </button>
    </div>
  );
}

/** Render log lines: all lines when small, a windowed virtual list when large.
 * Both highlight failure lines, collapse giant lines, and offer a jump-to-error. */
export function LogLines({ lines, stageId, baseMs }: { lines: string[]; stageId?: string; baseMs?: number }): JSX.Element {
  const { t } = useTranslation("runs");
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(420);
  const scroller = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<number, HTMLDivElement>());
  const cursor = useRef(0);
  useEffect(() => {
    if (scroller.current) setViewH(scroller.current.clientHeight || 420);
  }, []);
  const lineId = (i: number): string | undefined => (stageId !== undefined ? `log-${stageId}-${i}` : undefined);
  const lineHref = (i: number): string | undefined => (stageId !== undefined ? `#log-${stageId}-${i}` : undefined);

  // Arriving with a #log-<stage>-<line> permalink: scroll that line into view.
  useEffect(() => {
    if (stageId === undefined) return;
    const m = /^#log-(.+)-(\d+)$/.exec(window.location.hash);
    if (!m || m[1] !== stageId) return;
    const line = Number(m[2]);
    if (lines.length > VIRTUAL_THRESHOLD) {
      if (scroller.current) scroller.current.scrollTop = Math.max(0, line * LINE_H - (scroller.current.clientHeight || 420) / 2);
    } else {
      rowRefs.current.get(line)?.scrollIntoView({ block: "center" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageId, lines.length]);

  const errorIndices = useMemo(
    () => lines.reduce<number[]>((acc, l, i) => (isErrLine(l) ? (acc.push(i), acc) : acc), []),
    [lines],
  );
  const virtual = lines.length > VIRTUAL_THRESHOLD;

  const jumpNext = (): void => {
    if (errorIndices.length === 0) return;
    const idx = errorIndices[cursor.current % errorIndices.length]!;
    cursor.current += 1;
    if (virtual && scroller.current) scroller.current.scrollTop = Math.max(0, idx * LINE_H - viewH / 2);
    else rowRefs.current.get(idx)?.scrollIntoView({ block: "center" });
  };

  // Compact pill floating at the top-right, overlaying the log so it doesn't push lines down.
  const jump = errorIndices.length > 0 && (
    <button type="button" className="log-jump" onClick={jumpNext} title={t("detail.nextFailure")} aria-label={t("detail.nextFailure")}>
      ⚠ {errorIndices.length} ↓
    </button>
  );

  if (!virtual) {
    if (lines.length === 0) return <pre>{t("detail.noOutput")}</pre>;
    return (
      <div className="log-wrap">
        {jump}
        <div className="log-scroll" ref={scroller}>
          {lines.map((line, i) => (
            <div key={i} className="log-line-w" id={lineId(i)} ref={(el) => { if (el) rowRefs.current.set(i, el); else rowRefs.current.delete(i); }}>
              <LogLine text={line} href={lineHref(i)} baseMs={baseMs} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  const { start, end } = visibleRange(scrollTop, viewH, lines.length);
  return (
    <div className="log-wrap">
      {jump}
      <div
        ref={scroller}
        className="log-scroll log-virtual"
        onScroll={(e) => {
          setScrollTop(e.currentTarget.scrollTop);
          setViewH(e.currentTarget.clientHeight);
        }}
      >
        <div style={{ height: lines.length * LINE_H, position: "relative" }}>
          <div style={{ position: "absolute", top: start * LINE_H, left: 0, right: 0 }}>
            {lines.slice(start, end).map((line, i) => (
              <div className="log-row" id={lineId(start + i)} key={start + i}><LogLine text={line} fixed href={lineHref(start + i)} baseMs={baseMs} /></div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// The bits of the execution-plan IR the live view needs (payload is `unknown`).
interface PlanLite { name: string; stages: Array<{ id: string; name: string }> }

/** Run detail: a live console (EventSource) while running, the canonical
 * timeline + logs once terminal. */
export function RunDetail({ runId, onSelectRun }: { runId: string; onSelectRun: (id: string) => void }): JSX.Element {
  const { t } = useTranslation("runs");
  const [live, setLive] = useState(false);
  const detailQuery = useRunQuery(runId);
  const detail = detailQuery.data ?? null;
  const onLiveDone = useCallback(() => { setLive(false); void detailQuery.refetch(); }, [detailQuery.refetch]);

  useEffect(() => {
    setLive(detail !== null && !isTerminal(detail.run.status));
  }, [detail, runId]);

  if (detail === null) {
    const state = resolveState({
      isLoading: detailQuery.isLoading,
      error: detailQuery.error,
      messages: { loading: t("detail.loading"), notFound: t("detail.notFound"), error: t("detail.loadError") },
    });
    return <StateView state={state} />;
  }
  if (live) {
    return <LiveRun runId={runId} initial={detail} onDone={onLiveDone} />;
  }
  return <StaticRun detail={detail} onSelectRun={onSelectRun} />;
}

/** Expand a failed stage's log section and bring it into view. */
function jumpToStage(stageId: string): void {
  const el = document.getElementById(`log-sec-${stageId}`);
  if (el instanceof HTMLDetailsElement) el.open = true;
  el?.scrollIntoView({ block: "start" });
}

function FailureBanner({ reason, violations, stages }: { reason: string; violations?: string[]; stages?: Array<{ stageId: string; name: string }> }): JSX.Element {
  return (
    <div className="banner fail">
      <b>
        {reason}
        {stages?.map((s) => (
          <button key={s.stageId} type="button" className="banner-stage-link" onClick={() => jumpToStage(s.stageId)}>{s.name}</button>
        ))}
      </b>
      {violations && violations.length > 0 && <ul>{violations.map((v, i) => <li key={i}>{v}</li>)}</ul>}
    </div>
  );
}

function StaticRun({ detail, onSelectRun }: { detail: RunDetailDto; onSelectRun: (id: string) => void }): JSX.Element {
  const { t } = useTranslation("runs");
  // Slug from the route (`/w/:workspaceSlug/runs/:id`); keeps run links scoped.
  const { workspaceSlug } = useParams();
  const workspace = useOptionalWorkspace();
  const notify = useNotificationStore((s) => s.notify);
  const wsBase = workspaceSlug ? `/w/${encodeURIComponent(workspaceSlug)}` : "";
  const runBase = `${wsBase}/runs`;
  const { run, stages, logs } = detail;
  // The project crumb only renders workspace-scoped, so skip the fetch otherwise.
  const project = useProjectQuery(workspaceSlug ? run.projectId ?? "" : "").data?.project;
  // The human identity: "#N" leads everywhere; the pipeline gives it context.
  const runTitle = run.runNumber != null ? `${run.pipeline} #${run.runNumber}` : run.pipeline;
  const total = run.durationMs || 1;
  const artifactsQuery = useArtifactsQuery(run.id, true);
  const artifacts = artifactsQuery.data ?? [];
  const tests = useTestResultsQuery(run.id, true).data ?? null;
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<string | null>(null);
  // Full stage logs pulled on demand (replacing the inline tail) keyed by stageId.
  const [fullLogs, setFullLogs] = useState<Record<string, string>>({});
  const [loadingFull, setLoadingFull] = useState<string | null>(null);
  const retryRun = useRetryRunMutation(onSelectRun);
  const replayRun = useReplayRunMutation(onSelectRun);

  // Split each stage's log into lines, memoized so re-renders don't re-split megabytes.
  const linesByStage = useMemo(() => {
    const map: Record<string, string[]> = {};
    for (const s of stages) map[s.stageId] = (fullLogs[s.stageId] ?? logs[s.stageId] ?? "").split("\n");
    return map;
  }, [stages, logs, fullLogs]);

  async function loadFull(stageId: string): Promise<void> {
    setLoadingFull(stageId);
    try {
      const text = await fetchFullStageLog(run.id, stageId);
      setFullLogs((prev) => ({ ...prev, [stageId]: text }));
    } catch {
      /* keep the inline tail on failure */
    } finally {
      setLoadingFull(null);
    }
  }

  // For a failure with no failed stage (clone/setup/policy), pull the reason
  // from the durable run.error event.
  const failed = run.status === "failed" || run.status === "cancelled";
  const failedStages = stages.filter((s) => s.status === "failed");
  // A #log-<stage>-<line> permalink opens that stage's log section on load.
  const hashStage = useMemo(() => /^#log-(.+)-\d+$/.exec(window.location.hash)?.[1] ?? null, []);
  const errorEventsQuery = useRunEventsQuery(run.id, failed && failedStages.length === 0);

  // Cache hit/miss summary from the durable event log (visibility).
  const allEvents = useRunEventsQuery(run.id, true).data?.events ?? [];
  const cacheStats = useMemo(() => {
    let hits = 0, misses = 0, saves = 0;
    for (const e of allEvents) {
      const p = e.payload as { type?: string; hit?: boolean };
      if (p?.type === "cache.restored") p.hit ? hits++ : misses++;
      else if (p?.type === "cache.saved") saves++;
    }
    return { hits, misses, saves };
  }, [allEvents]);
  useEffect(() => {
    const err = errorEventsQuery.data?.events.find((e) => e.type === "run.error");
    const p = err?.payload as { message?: string } | undefined;
    if (p?.message) setReason(p.message);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [errorEventsQuery.data, run.id]);

  async function rerun(kind: "retry" | "replay"): Promise<void> {
    setBusy(true);
    try {
      if (kind === "retry") await retryRun.mutateAsync(run.id);
      else await replayRun.mutateAsync(run.id);
    } catch {
      setBusy(false);
    }
  }
  // Capability-gated like the sidebar: a viewer used to see an enabled Retry and
  // get a server-side rejection on click. Outside a workspace shell (an uploaded
  // run) there is no capability set, and the server already limits those to
  // instance admins.
  const mayRerun = workspace === null || workspace.capabilities.retryRun;
  const action = !mayRerun
    ? null
    : run.projectId
      ? { kind: "retry" as const, label: t("detail.retry") }
      : detail.replayable
        ? { kind: "replay" as const, label: t("detail.replay") }
        : null;

  return (
    <div className="rd">
      <Breadcrumbs items={[
        ...(workspaceSlug ? [{ label: workspace?.name ?? workspaceSlug, to: wsBase }] : []),
        ...(workspaceSlug && project ? [{ label: project.name, to: `${wsBase}/projects/${encodeURIComponent(project.slug)}` }] : []),
        { label: t("title"), to: workspaceSlug && project ? `${wsBase}/projects/${encodeURIComponent(project.slug)}/runs` : runBase },
        { label: runTitle },
      ]} />

      <div className="rd-head">
        <h1 className="rd-title">{runTitle}</h1>
        <Dot status={run.status} />
        <span className="rd-head-sp" />
        <WatchButton resourceType="run" resourceId={run.id} />
        {run.projectId && <Button variant="secondary" to={`${runBase}/${encodeURIComponent(run.id)}/compare`}><GitCompare className="icon" aria-hidden="true" />{t("detail.compare")}</Button>}
        <Button variant="secondary" href={logsDownloadUrl(run.id)}><Download className="icon" aria-hidden="true" />{t("detail.downloadLogs")}</Button>
        {action && <Button variant="primary" onClick={() => void rerun(action.kind)} disabled={busy}><RotateCcw className="icon" aria-hidden="true" />{busy ? "…" : action.label}</Button>}
      </div>
      <div className="rd-meta">
        <span className="rd-run-id">
          <span className="run-id">{run.id}</span>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={t("detail.copyId")}
            onClick={() => void navigator.clipboard?.writeText(run.id).then(
              () => notify("success", t("actions.copied", { ns: "common" })),
              () => notify("error", t("actions.copyError", { ns: "common" })),
            )}
          >
            <Copy className="icon" aria-hidden="true" />
          </Button>
        </span><i>·</i><span>{fmtTimeZ(run.startedAt)}</span><i>·</i><span className="rd-meta-strong">{fmtDur(run.durationMs)}</span>
        {run.gitBranch ? <><i>·</i><span><GitBranch className="icon-inline" aria-hidden="true" /> {run.gitBranch}</span></> : ""}
        {run.triggeredBy ? <><i>·</i><TriggerActor triggeredBy={run.triggeredBy} /></> : ""}
        {run.workerId ? <><i>·</i><span className="worker"><Cpu className="icon-inline" aria-hidden="true" /> {run.workerId}</span></> : ""}
        {cacheStats.hits + cacheStats.misses + cacheStats.saves > 0 && (
          <span className="rd-cache"><Zap className="icon-inline" aria-hidden="true" />{t("detail.cache", { hits: cacheStats.hits, misses: cacheStats.misses, saves: cacheStats.saves })}</span>
        )}
      </div>

      {failed && (
        failedStages.length > 0
          ? <FailureBanner reason={t("detail.failedAtLabel")} stages={failedStages.map((s) => ({ stageId: s.stageId, name: s.name }))} />
          : <FailureBanner reason={reason ?? (run.status === "cancelled" ? t("detail.cancelled") : t("detail.failed"))} />
      )}

      <div className="rd-cols">
        <div className="rd-main">

      {stages.length > 0 && <>
      <div className="section-title">{t("detail.timeline")}</div>
      <div className="fcard">
      <div className="gantt">
        {stages.map((s, i) => {
          const offset = Math.max(0, (s.startedAt || run.startedAt) - run.startedAt);
          const left = Math.min(99, (offset / total) * 100);
          const width = Math.max(0.6, (s.durationMs / total) * 100);
          return (
            <div className="grow" key={s.stageId}>
              <div className="gname">{s.name}</div>
              <div className="gtrack">
                <div className={`gbar ${s.status} gbar-enter`} style={{ left: `${left}%`, width: `${Math.min(100 - left, width)}%`, transformOrigin: "left center", animationDelay: `${Math.min(i * 0.05, 0.6)}s` }} title={`${s.name} · ${s.status} · ${fmtDur(s.durationMs)}`} />
              </div>
              <div className="gdur">{fmtDur(s.durationMs)}</div>
            </div>
          );
        })}
      </div>
      </div>
      </>}

      {tests && tests.totals.tests > 0 && (
        <>
          <div className="section-title">
            {t("detail.tests")}
            <span className="test-summary">
              <span className="t-pass">{t("detail.passed", { count: tests.totals.tests - tests.totals.failures - tests.totals.errors - tests.totals.skipped })}</span>
              {tests.totals.failures + tests.totals.errors > 0 && <span className="t-fail">{t("detail.testFailed", { count: tests.totals.failures + tests.totals.errors })}</span>}
              {tests.totals.skipped > 0 && <span className="t-skip">{t("detail.skipped", { count: tests.totals.skipped })}</span>}
              <span className="proj-sub">· {fmtDur(tests.totals.timeMs)}</span>
            </span>
          </div>
          {tests.suites.map((s) => {
            const failed = s.cases.filter((c) => c.status === "failed" || c.status === "error");
            return (
              <details className="log" key={`${s.artifact}:${s.name}`} open={failed.length > 0}>
                <summary>
                  {s.name} <span className="badge">{s.stageId}</span>{" "}
                  <span className="proj-sub">{t("detail.suite", { tests: s.tests, failed: s.failures + s.errors, skipped: s.skipped })}</span>
                </summary>
                {failed.length === 0 ? (
                  <pre>{t("detail.allPassed", { count: s.tests })}</pre>
                ) : (
                  <div className="test-fails">
                    {failed.map((c, i) => (
                      <div className="test-fail" key={i}>
                        <div className="test-name"><X className="icon-inline" aria-hidden="true" /> {c.classname ? `${c.classname} › ` : ""}{c.name}</div>
                        {c.message && <pre className="test-msg">{c.message}</pre>}
                      </div>
                    ))}
                  </div>
                )}
              </details>
            );
          })}
        </>
      )}

      {artifacts.length > 0 && (
        <>
          <div className="section-title">
            {t("detail.artifacts", { count: artifacts.length })}
            <a className="iconbtn rd-dl-all" href={artifactsArchiveUrl(run.id)}><Download className="icon" aria-hidden="true" />{t("detail.downloadAll")}</a>
          </div>
          <DataTable
            columns={[
              { key: "name", header: t("detail.artifact"), primary: true, cell: (a) => <a href={artifactDownloadUrl(run.id, a.name)} download>{a.name}</a> },
              { key: "stage", header: t("detail.stage"), hideBelow: "tablet", cell: (a) => <span className="proj-sub">{a.stageId}</span> },
              { key: "size", header: t("detail.size"), align: "end", cell: (a) => <span className="gdur">{fmtBytes(a.sizeBytes)}</span> },
              { key: "sha", header: t("detail.checksum"), hideBelow: "tablet", cell: (a) => <span className="run-id" title={a.sha256}>{a.sha256.slice(0, 12)}</span> },
            ]}
            rows={artifacts}
            rowKey={(a) => a.name}
            ariaLabel={t("detail.runArtifacts")}
          />
        </>
      )}

      <div className="section-title">{t("detail.logs")}</div>
      {stages.map((s) => {
        const lines = linesByStage[s.stageId] ?? [];
        const size = detail.logSizes?.[s.stageId];
        const truncated = detail.logsTruncated?.[s.stageId] === true && fullLogs[s.stageId] === undefined;
        return (
          <details className="log" key={s.stageId} id={`log-sec-${s.stageId}`} open={s.status === "failed" || s.stageId === hashStage}>
            <summary>
              <Dot status={s.status} /> {s.name}
              {s.status === "skipped" && (
                <span className="rd-skip-reason">
                  {failedStages.length > 0
                    ? t("detail.skippedAfterFail", { stage: failedStages[0]!.name })
                    : failed ? t("detail.skippedEarlier") : t("detail.skippedCondition")}
                </span>
              )}
              {truncated && size ? <span className="badge rd-tail-badge">{t("detail.tail", { size: fmtBytes(size) })}</span> : null}
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={t("detail.copyLog", { stage: s.name })}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void navigator.clipboard?.writeText(fullLogs[s.stageId] ?? logs[s.stageId] ?? "").then(
                    () => notify("success", t("actions.copied", { ns: "common" })),
                    () => notify("error", t("actions.copyError", { ns: "common" })),
                  );
                }}
              >
                <Copy className="icon" aria-hidden="true" />
              </Button>
            </summary>
            {truncated && (
              <div className="log-trunc">
                {t("detail.lastLines")}{" "}
                <button className="iconbtn" disabled={loadingFull === s.stageId} onClick={() => void loadFull(s.stageId)}>
                  {loadingFull === s.stageId ? t("detail.loadingFull") : t("detail.loadFull")}
                </button>
              </div>
            )}
            <LogLines lines={lines} stageId={s.stageId} baseMs={run.startedAt} />
          </details>
        );
      })}
        </div>

        <aside className="rd-rail">
          <div className="rd-sum">
            <div className="rd-sum-head">{t("detail.summary")}</div>
            <div className="rd-sum-body">
              <div className="rd-sum-row"><span>{t("detail.status")}</span><Dot status={run.status} /></div>
              <div className="rd-sum-row"><span>{t("detail.duration")}</span><span className="rd-sum-mono">{fmtDur(run.durationMs)}</span></div>
              {run.triggeredBy && <div className="rd-sum-row"><span>{t("detail.trigger")}</span><span className="rd-sum-mono">{fmtTrigger(run.triggeredBy)}</span></div>}
              {run.gitBranch && <div className="rd-sum-row"><span>{t("detail.branch")}</span><span className="rd-sum-mono">{run.gitBranch}</span></div>}
              {run.source && <div className="rd-sum-row"><span>{t("detail.event")}</span><span className="rd-sum-mono">{run.source.eventType}{run.source.changeNumber !== null ? ` #${run.source.changeNumber}` : ""}</span></div>}
              {run.source && run.gitSha && (
                <div className="rd-sum-row">
                  <span>{t("detail.commit")}</span>
                  <span className="rd-sum-mono">
                    {run.gitSha.slice(0, 12)}
                    {run.commit && <span className="rd-sum-commit-msg">{run.commit.message}</span>}
                  </span>
                </div>
              )}
              {run.commit?.authorName && (
                <div className="rd-sum-row">
                  <span>{t("detail.author")}</span>
                  <span className="rd-sum-mono">
                    {run.commit.authorName}
                    {run.commit.authoredAt !== null && ` · ${fmtTimeZ(run.commit.authoredAt)}`}
                  </span>
                </div>
              )}
              {run.workerId && <div className="rd-sum-row"><span>{t("detail.worker")}</span><span className="rd-sum-mono">{run.workerId}</span></div>}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

interface StageView { id: string; name: string; status: string; durationMs: number | null }

function LiveRun({ runId, initial, onDone }: { runId: string; initial: RunDetailDto; onDone: () => void }): JSX.Element {
  // Same gate as StaticRun's rerun action; null outside a workspace shell.
  const workspace = useOptionalWorkspace();
  const mayCancel = workspace === null || workspace.capabilities.cancelRun;
  const { t } = useTranslation("runs");
  const [pipeline, setPipeline] = useState(initial.run.pipeline);
  const [status, setStatus] = useState(initial.run.status);
  const [worker, setWorker] = useState<string | null>(initial.run.workerId);
  const [stages, setStages] = useState<StageView[]>([]);
  const [log, setLog] = useState("");
  const [started, setStarted] = useState(false);
  const [position, setPosition] = useState<number | null>(initial.queuePosition);
  const [failure, setFailure] = useState<{ reason: string; violations?: string[] } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const curStage = useRef<string | null>(null);
  const stageNames = useRef<Record<string, string>>({});
  const cancelRun = useCancelRunMutation(runId);
  const confirm = useConfirm();
  const queuedRunQuery = useRunQuery(runId, { enabled: !started, refetchInterval: !started ? 2500 : false });

  async function cancel(): Promise<void> {
    const ok = await confirm({ title: t("detail.cancelTitle"), body: t("detail.cancelBody", { runId }), confirmLabel: t("detail.cancelRun"), cancelLabel: t("detail.keepRunning"), danger: true });
    if (!ok) return;
    setCancelling(true);
    try { await cancelRun.mutateAsync(); } catch { setCancelling(false); }
  }

  // While still queued, refresh the queue position until the run starts.
  useEffect(() => {
    const queued = queuedRunQuery.data;
    if (queued === undefined) return;
    setPosition(queued.queuePosition);
    if (queued.run.workerId) setWorker(queued.run.workerId);
  }, [queuedRunQuery.data]);

  useEffect(() => {
    const logBatcher = createLogBatcher((chunk) => setLog((prev) => capTail(prev + chunk, MAX_LIVE_LOG)));
    const apply = (stored: RunEventDto): void => {
      if (stored.workerId) setWorker(stored.workerId);
      const ev = stored.payload as { type: string; plan?: PlanLite; stageId?: string; status?: string; durationMs?: number; chunk?: string; message?: string; violations?: string[] };
      switch (ev.type) {
        case "run.started":
          setStarted(true);
          if (ev.plan) {
            setPipeline(ev.plan.name);
            stageNames.current = Object.fromEntries(ev.plan.stages.map((s) => [s.id, s.name]));
            setStages(ev.plan.stages.map((s) => ({ id: s.id, name: s.name, status: "pending", durationMs: null })));
          }
          break;
        case "stage.started":
          curStage.current = ev.stageId ?? null;
          setStages((prev) => prev.map((s) => (s.id === ev.stageId ? { ...s, status: "running" } : s)));
          break;
        case "stage.finished":
          setStages((prev) => prev.map((s) => (s.id === ev.stageId ? { ...s, status: ev.status ?? "success", durationMs: ev.durationMs ?? null } : s)));
          break;
        case "stage.skipped":
          setStages((prev) => prev.map((s) => (s.id === ev.stageId ? { ...s, status: "skipped", durationMs: 0 } : s)));
          break;
        case "step.output": {
          setStarted(true);
          const sid = ev.stageId ?? "";
          const prefix = sid !== curStage.current ? `\n── ${stageNames.current[sid] ?? sid} ──\n` : "";
          curStage.current = sid;
          logBatcher.push(prefix + (ev.chunk ?? ""));
          break;
        }
        case "run.finished":
          setStatus(ev.status ?? "success");
          break;
        case "run.error":
          setStarted(true);
          setStatus("failed");
          setFailure({ reason: ev.message ?? t("detail.failed"), ...(ev.violations ? { violations: ev.violations } : {}) });
          break;
      }
    };
    const close = openRunEvents(runId, apply, onDone);
    return () => { close(); logBatcher.dispose(); };
  }, [runId, onDone]);

  // Freshest capacity classification for the queued state (the query refetches
  // every 2.5s while queued); fall back to the initial snapshot before it lands.
  const latestQueued = queuedRunQuery.data ?? initial;
  const capState = latestQueued.capacityState ?? null;
  const capExpl = latestQueued.capacityExplanation;
  const capBlocked = capState !== null && capState !== "ready" && capState !== "waiting_capacity";

  return (
    <div>
      <h2>
        {pipeline}<Dot status={status} />
        {!isTerminal(status) && <span className="live-tag"><span className="live-dot" />{t("detail.live")}</span>}
        {!isTerminal(status) && mayCancel && (
          <span className="hdr-actions">
            <Button variant="secondary" onClick={() => void cancel()} disabled={cancelling}><Ban className="icon" aria-hidden="true" />{cancelling ? t("detail.cancelling") : t("detail.cancel")}</Button>
          </span>
        )}
      </h2>
      <div className="meta">
        {runIdLabel(initial.run)} · {t("detail.live")}
        {initial.run.gitBranch ? <> · <GitBranch className="icon-inline" aria-hidden="true" /> {initial.run.gitBranch}</> : ""}
        {initial.run.triggeredBy ? ` · ${initial.run.triggeredBy}` : ""}
        {initial.run.startedAt ? ` · ${t("detail.started", { time: fmtAgo(initial.run.startedAt) })}` : ""}
        {worker ? <> · <span className="worker"><Cpu className="icon-inline" aria-hidden="true" /> {worker}</span></> : ""}
      </div>

      {failure && <FailureBanner reason={failure.reason} {...(failure.violations ? { violations: failure.violations } : {})} />}

      {!started ? (
        capBlocked ? (
          <div className="banner fail">
            <b>{t("detail.blocked")}</b>
            <span>{capExpl || t("detail.noWorker")}{position && position > 0 ? ` · ${t("detail.position", { position })}` : ""}</span>
          </div>
        ) : capState === "waiting_capacity" ? (
          <div className="banner warn">
            <b>{t("detail.waitingCapacity")}</b>
            <span>{capExpl || t("detail.saturated")}{position && position > 0 ? ` · ${t("detail.position", { position })}` : ""}</span>
          </div>
        ) : (
          <div className="queued-wait">
            {capExpl
              ? t("detail.queuedReason", { reason: capExpl })
              : initial.run.requiredLabels.length > 0 || initial.run.requiredCapabilities.length > 0
                ? t("detail.queuedRequirements", { requirements: [...initial.run.requiredLabels, ...initial.run.requiredCapabilities].join(", ") })
                : position && position > 0
                  ? t("detail.queuedPosition", { position })
                  : t("detail.queued")}
          </div>
        )
      ) : (
        <>
          <div className="section-title">{t("detail.stages")}</div>
          <div className="run-stages">
            {stages.map((s) => (
              <div className={`run-stage-row ${s.status === "running" ? "running" : ""} ${s.status === "pending" ? "pending" : ""}`} key={s.id}>
                <StatusText status={s.status} />
                <span className="run-stage-name">{s.name}</span>
                <span className="run-stage-dur">{s.status === "pending" ? t("detail.pending") : s.durationMs != null ? fmtDur(s.durationMs) : ""}</span>
              </div>
            ))}
          </div>
          <div className="section-title">{t("detail.output")}</div>
          <LiveLog text={log} />
        </>
      )}
    </div>
  );
}

function LiveLog({ text }: { text: string }): JSX.Element {
  const ref = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    if (ref.current && pinned.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);
  return <pre className="live-log" ref={ref} onScroll={(event) => {
    const el = event.currentTarget;
    pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 32;
  }}>{text}</pre>;
}
