/**
 * Pure run-to-run comparison. Diffs two runs' stages so a maintainer can
 * see, on one screen, what changed between a failed run and the last successful
 * one: which stage started failing, what was added/removed, and where time went.
 */
import type { RunSummaryDto, StageChange, StageComparisonDto, StageDto, RunComparisonDto } from "@flowwright/api-contract";

/** A duration delta counts as slower/faster only past both an absolute and a
 * relative floor, so trivial run-to-run jitter reads as `unchanged`. */
const SLOW_ABS_MS = 100;
const SLOW_REL = 0.1;

function classify(base: StageDto | undefined, target: StageDto | undefined, deltaMs: number | null): StageChange {
  if (base === undefined) return "added";
  if (target === undefined) return "removed";
  if (base.status !== target.status) return "status-changed";
  if (deltaMs !== null && Math.abs(deltaMs) >= SLOW_ABS_MS && Math.abs(deltaMs) >= base.durationMs * SLOW_REL) {
    return deltaMs > 0 ? "slower" : "faster";
  }
  return "unchanged";
}

/** Build the comparison of `target` against an older `base` run. Stages are
 * matched by `stageId`, ordered by the target's stage order with base-only
 * (removed) stages appended. */
export function buildRunComparison(
  base: RunSummaryDto,
  target: RunSummaryDto,
  baseStages: StageDto[],
  targetStages: StageDto[],
): RunComparisonDto {
  const baseById = new Map(baseStages.map((s) => [s.stageId, s]));
  const targetById = new Map(targetStages.map((s) => [s.stageId, s]));

  const order: string[] = [];
  const seen = new Set<string>();
  for (const s of targetStages) { order.push(s.stageId); seen.add(s.stageId); }
  for (const s of baseStages) if (!seen.has(s.stageId)) order.push(s.stageId);

  const stages: StageComparisonDto[] = order.map((id) => {
    const b = baseById.get(id);
    const t = targetById.get(id);
    const durationDeltaMs = b !== undefined && t !== undefined ? t.durationMs - b.durationMs : null;
    return {
      stageId: id,
      name: (t ?? b)!.name,
      change: classify(b, t, durationDeltaMs),
      baseStatus: b?.status ?? null,
      baseDurationMs: b?.durationMs ?? null,
      targetStatus: t?.status ?? null,
      targetDurationMs: t?.durationMs ?? null,
      durationDeltaMs,
    };
  });

  const durationDeltaMs = base.durationMs !== null && target.durationMs !== null ? target.durationMs - base.durationMs : null;
  return { base, target, durationDeltaMs, stages };
}
