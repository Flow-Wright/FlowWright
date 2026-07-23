/**
 * The one toggle switch. A `role="switch"` button with a sliding knob, styled
 * from global tokens so it renders correctly on any route (not just the
 * settings `.detail-canvas` scope). Replaces the hand-rolled `op-switch` markup
 * that was duplicated across settings pages and the announcement editor.
 */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
  className,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`switch ${checked ? "on" : ""} ${className ?? ""}`}
      // Toggles often live inside a clickable header — don't bubble to it.
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
    >
      <span className="switch-knob" />
    </button>
  );
}
