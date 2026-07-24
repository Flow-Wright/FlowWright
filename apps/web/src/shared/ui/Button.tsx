/**
 * The one button. Replaces the ~20 per-feature button classes (`.proj-new`,
 * `.creds-new`, `.pd-btn*`, `.rd-btn*`, `.ws-sec-btn`, `.dash-run-btn`, …) with a
 * single component whose size/radius/font come from the design tokens. Renders as
 * a `<button>` by default, a React-Router `<Link>` when given `to`, or an `<a>`
 * when given `href` — so the same visual contract covers actions and navigation.
 *
 * Destructive actions use `variant="danger"` and should be paired with a confirm
 * from `useConfirm()` (see ConfirmDialog) — that is the app-wide contract.
 */
import { Link, type LinkProps } from "react-router-dom";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

interface BaseProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Square, icon-centered button — pass an `aria-label` for it. */
  iconOnly?: boolean;
  /** In-progress: prepend a spinner and disable the button (button form only). */
  loading?: boolean;
  className?: string;
  children?: React.ReactNode;
}

type AsButton = BaseProps &
  Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "className"> & { to?: undefined; href?: undefined };
type AsLink = BaseProps & Omit<LinkProps, "className"> & { to: LinkProps["to"]; href?: undefined };
type AsAnchor = BaseProps &
  Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "className"> & { href: string; to?: undefined };

export type ButtonProps = AsButton | AsLink | AsAnchor;

function classes(variant: ButtonVariant, size: ButtonSize, iconOnly: boolean, extra?: string): string {
  return ["btn", `btn--${variant}`, `btn--${size}`, iconOnly ? "btn--icon" : "", extra ?? ""]
    .filter(Boolean)
    .join(" ");
}

export function Button(props: ButtonProps): JSX.Element {
  const { variant = "secondary", size = "md", iconOnly = false, loading = false, className, children, ...rest } = props;
  const cls = classes(variant, size, iconOnly, className);

  if ("to" in rest && rest.to !== undefined) {
    const { to, ...linkRest } = rest as AsLink;
    return <Link to={to} className={cls} {...linkRest}>{children}</Link>;
  }
  if ("href" in rest && rest.href !== undefined) {
    return <a className={cls} {...(rest as AsAnchor)}>{children}</a>;
  }
  const buttonRest = rest as AsButton;
  return (
    <button className={cls} type={buttonRest.type ?? "button"} {...buttonRest} disabled={buttonRest.disabled || loading} aria-busy={loading || undefined}>
      {loading && <span className="btn-spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}
