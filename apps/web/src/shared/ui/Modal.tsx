/**
 * A focus-trapping modal dialog: closes on Escape or backdrop
 * click, traps Tab within the dialog, focuses a chosen element on open, and
 * restores focus to the trigger on close.
 */
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function Modal({
  labelledBy,
  onClose,
  initialFocus,
  children,
}: {
  labelledBy: string;
  onClose: () => void;
  /** CSS selector (within the dialog) to focus on open; defaults to the first focusable. */
  initialFocus?: string;
  children: React.ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    restoreRef.current = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const focusables = (): HTMLElement[] => (el ? Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)) : []);
    const wanted = initialFocus ? el?.querySelector<HTMLElement>(initialFocus) : focusables()[0];
    (wanted ?? el)?.focus();

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      } else if (e.key === "Tab") {
        const f = focusables();
        if (f.length === 0) return;
        const first = f[0]!;
        const last = f[f.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      restoreRef.current?.focus?.();
    };
  }, [onClose, initialFocus]);

  // Portal to <body> so an ancestor transform/animation (e.g. the page-transition
  // wrapper) can't capture the overlay's `position: fixed` and mis-center it.
  return createPortal(
    <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby={labelledBy} ref={ref} tabIndex={-1}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
