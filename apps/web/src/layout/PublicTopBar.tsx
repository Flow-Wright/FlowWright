/**
 * The bar shown across unauthenticated surfaces (login, register, first-run setup).
 * Mirrors the authenticated `TopBar` brand so the public and signed-in shells feel
 * like one product, and gives the language selector a single consistent home
 * (previously it floated in a different spot on each page).
 */
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { MascotImage } from "../shared/ui/MascotImage";
import { LanguageSelector } from "../i18n/LanguageSelector";
import { ThemeToggle } from "./ThemeToggle";

export function PublicTopBar(): JSX.Element {
  const { t } = useTranslation("shell");
  return (
    <header className="public-topbar">
      <Link className="public-topbar__brand" to="/" aria-label={t("topbar.home")}>
        <MascotImage sizes="32px" />
        {/* i18n-ignore -- product brand name */}
        <span className="public-topbar__wordmark">FlowWright</span>
      </Link>
      <div className="public-topbar__actions">
        <ThemeToggle />
        <LanguageSelector compact />
      </div>
    </header>
  );
}
