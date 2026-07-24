/**
 * Reusable FlowWright beaver badge: the mascot sits in a tinted circular halo with a small
 * status pip in the corner. It brings warmth to modals, empty states, and toasts
 * while the pip keeps the state legible at a glance.
 *
 * Themed purely through the semantic status tokens (`--ok/--accent/--warn/--fail`),
 * so the halo tint, pip colour, and pip-glyph contrast all resolve correctly in
 * both light and dark themes with no per-theme overrides.
 */
import { Check, Info, TriangleAlert, type LucideIcon } from "lucide-react";
import { MascotImage } from "./MascotImage";

export type BeaverTone = "success" | "info" | "warning" | "danger" | "neutral";
export type BeaverSize = "toast" | "inline" | "hero" | "empty";

/** Pip glyph per status tone (lucide, matching the app's icon set). `neutral` has
 * no pip. Colour is inherited so the CSS controls per-theme contrast. */
const PIP_ICON: Record<Exclude<BeaverTone, "neutral">, LucideIcon> = {
  success: Check,
  info: Info,
  warning: TriangleAlert,
  danger: TriangleAlert,
};

interface BeaverBadgeProps {
  tone?: BeaverTone;
  size?: BeaverSize;
  /** Force the pip on/off (defaults: shown for status tones, hidden for neutral). */
  pip?: boolean;
  /** Accessible name; when omitted the badge is decorative (`aria-hidden`). */
  label?: string;
  className?: string;
}

export function BeaverBadge({ tone = "neutral", size = "inline", pip, label, className }: BeaverBadgeProps): JSX.Element {
  const showPip = (pip ?? tone !== "neutral") && tone !== "neutral";
  const PipIcon = tone === "neutral" ? null : PIP_ICON[tone];
  return (
    <span
      className={`beaver-badge beaver-badge--${size} bv-${tone} ${className ?? ""}`}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <span className="beaver-halo"><MascotImage sizes="96px" /></span>
      {showPip && PipIcon && <span className="beaver-pip"><PipIcon strokeWidth={2.75} aria-hidden="true" /></span>}
    </span>
  );
}
