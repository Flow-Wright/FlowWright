/**
 * Minimalist light/dark toggle for the public top bar. Uses the same circular
 * View-Transition reveal as the in-app switcher (origin = the click point).
 * Hidden when an admin has enforced a theme (the switch is locked).
 */
import { Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { switchTheme, useThemeStore } from "../shared/lib/theme";

export function ThemeToggle(): JSX.Element | null {
  const { t } = useTranslation("common");
  const resolved = useThemeStore((s) => s.resolved);
  const locked = useThemeStore((s) => s.locked);
  if (locked) return null;
  const next = resolved === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      className="theme-toggle"
      aria-label={t("navigation.switchTheme")}
      title={t("navigation.switchTheme")}
      onClick={(e) => switchTheme(next, { x: e.clientX, y: e.clientY })}
    >
      {resolved === "dark" ? <Sun className="icon" aria-hidden="true" /> : <Moon className="icon" aria-hidden="true" />}
    </button>
  );
}
