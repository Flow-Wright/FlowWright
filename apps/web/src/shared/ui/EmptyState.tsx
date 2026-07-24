/**
 * Empty state with the mascot in a tinted halo, a heading, a description, and
 * optional CTA buttons.
 * One reusable unit so every page/section empty looks the same in both themes.
 *
 * `size="page"` is the full hero for a page-level empty (a whole list is empty);
 * `size="compact"` fits inside a titled card/section that already has its own header.
 */
import { BeaverBadge, type BeaverTone } from "./BeaverBadge";

interface EmptyStateProps {
  /** Beaver tone (halo tint + optional pip). Empties are usually `neutral` (no pip). */
  tone?: BeaverTone;
  size?: "page" | "compact";
  title: string;
  description?: string;
  /** CTA button(s) — typically `<Button>` children. */
  actions?: React.ReactNode;
  className?: string;
}

export function EmptyState({ tone = "neutral", size = "page", title, description, actions, className }: EmptyStateProps): JSX.Element {
  return (
    <div className={`empty-state empty-state--${size} ${className ?? ""}`}>
      <BeaverBadge tone={tone} size={size === "page" ? "empty" : "inline"} />
      <h2 className="empty-state__title">{title}</h2>
      {description !== undefined && <p className="empty-state__desc">{description}</p>}
      {actions !== undefined && <div className="empty-state__actions">{actions}</div>}
    </div>
  );
}
