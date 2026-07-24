/**
 * Count-up number: tweens toward `value` on mount and whenever it changes, so the
 * dashboard stats feel live. `format` maps the raw number to display text (default:
 * rounded integer). Reduced-motion shows the value instantly.
 */
import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "../lib/use-reduced-motion";

export function CountUp({ value, format }: { value: number; format?: (n: number) => string }): JSX.Element {
  const reduce = useReducedMotion();
  const [display, setDisplay] = useState<number>(() => (reduce ? value : 0));
  const ref = useRef<number>(display);

  useEffect(() => {
    if (reduce) { ref.current = value; setDisplay(value); return undefined; }
    const from = ref.current;
    const started = performance.now();
    let frame = 0;
    const tick = (now: number): void => {
      const p = Math.min(1, (now - started) / 600);
      const eased = 1 - (1 - p) ** 3;
      const next = from + (value - from) * eased;
      ref.current = next;
      setDisplay(next);
      if (p < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, reduce]);

  const fmt = format ?? ((n: number) => String(Math.round(n)));
  return <>{fmt(display)}</>;
}
