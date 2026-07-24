export interface AnimatedProgressFillProps {
  value: number;
  className?: string | undefined;
}

/** Shared fill for determinate percentage bars. */
export function AnimatedProgressFill({ value, className }: AnimatedProgressFillProps): JSX.Element {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
  return (
    <span
      className={`animated-progress-fill ${className ?? ""}`}
      data-progress-fill=""
      data-progress-value={clamped}
      style={{ width: `${clamped}%` }}
    />
  );
}
