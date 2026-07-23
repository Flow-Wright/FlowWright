/** Minimal ANSI palette (no-op when color is disabled) and duration formatting. */
export function makeColor(enabled: boolean) {
  const wrap =
    (code: number) =>
    (s: string): string =>
      enabled ? `\x1b[${code}m${s}\x1b[0m` : s;
  return {
    green: wrap(32),
    red: wrap(31),
    yellow: wrap(33),
    cyan: wrap(36),
    dim: wrap(2),
    bold: wrap(1),
  };
}

export type Palette = ReturnType<typeof makeColor>;

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}
