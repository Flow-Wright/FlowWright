/**
 * Top-bar account menu: the avatar is a button that
 * opens a small menu — an identity header (name + email), Profile, Switch theme,
 * and Sign out. Click-outside / Escape close it, mirroring the workspace selector.
 */
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { LogOut, Moon, ShieldCheck, Sun, User } from "lucide-react";
import { useLogoutMutation } from "../shared/lib/query";
import { switchTheme, useThemeStore } from "../shared/lib/theme";
import { useTranslation } from "react-i18next";
import { initials } from "../shared/lib/identity";

export function AccountMenu({ name, email, role, profileTo }: { name: string; email?: string | undefined; role?: string | undefined; profileTo: string }): JSX.Element {
  const { t } = useTranslation(["shell", "common"]);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const logout = useLogoutMutation();
  const resolved = useThemeStore((s) => s.resolved);
  const locked = useThemeStore((s) => s.locked);
  const avatar = initials(name || "?");

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent): void => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent): void => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); };
  }, [open]);

  return (
    <div className="tb-account" ref={ref}>
      <button
        type="button"
        className="avatar-tile"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={role ? t("account.labelWithRole", { name, role }) : t("account.label", { name })}
        title={name}
        onClick={() => setOpen((o) => !o)}
      >
        {avatar}
      </button>

      {open && (
        <div className="tb-acct-menu" role="menu">
          <div className="tb-acct-head">
            <span className="avatar-tile tb-acct-avatar" aria-hidden="true">{avatar}</span>
            <span className="tb-acct-id">
              <span className="tb-acct-name">{name}</span>
              {email && <span className="tb-acct-email">{email}</span>}
            </span>
          </div>
          <div className="tb-acct-sep" />
          {role === "admin" && (
            <Link role="menuitem" className="tb-acct-item tb-acct-item--admin" to="/admin" onClick={() => setOpen(false)}>
              <ShieldCheck className="icon" aria-hidden="true" /> {t("navigation.administration", { ns: "common" })}
            </Link>
          )}
          <Link role="menuitem" className="tb-acct-item" to={profileTo} onClick={() => setOpen(false)}>
            <User className="icon" aria-hidden="true" /> {t("navigation.profile", { ns: "common" })}
          </Link>
          {!locked && (
            <button role="menuitem" type="button" className="tb-acct-item" onClick={(e) => switchTheme(resolved === "dark" ? "light" : "dark", { x: e.clientX, y: e.clientY })}>
              {resolved === "dark" ? <Sun className="icon" aria-hidden="true" /> : <Moon className="icon" aria-hidden="true" />} {t("navigation.switchTheme", { ns: "common" })}
            </button>
          )}
          <div className="tb-acct-sep" />
          <button
            role="menuitem"
            type="button"
            className="tb-acct-item tb-acct-item--danger"
            onClick={() => { setOpen(false); logout.mutate(undefined, { onSuccess: () => navigate("/login") }); }}
          >
            <LogOut className="icon" aria-hidden="true" /> {t("actions.signOut", { ns: "common" })}
          </button>
        </div>
      )}
    </div>
  );
}
