/**
 * Persistent, app-wide insecure-server banner. When the server is open (no auth
 * configured), anyone with network access is an implicit admin, so this warning
 * stays visible outside the compact top-bar indicator. Dismissable "for now" —
 * hidden state is ephemeral (returns on reload) so a security warning is never
 * permanently silenced. Wording is kept in sync with the Settings alert.
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Unlock, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MascotImage } from "../shared/ui/MascotImage";

export function InsecureBanner(): JSX.Element | null {
  const { t } = useTranslation("shell");
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  return (
    <div className="insecure-banner" role="alert">
      <span className="insecure-media">
        <MascotImage sizes="42px" />
        <span className="insecure-lock" aria-hidden="true"><Unlock /></span>
      </span>
      <span className="insecure-banner-text">
        <span className="insecure-title">{t("security.title")}</span>
        <span className="insecure-desc">{t("security.description")}</span>
      </span>
      <Link className="insecure-banner-cta" to="/admin/settings">
        {t("security.secureIt")} <ArrowRight className="icon" aria-hidden="true" />
      </Link>
      <button type="button" className="insecure-dismiss" aria-label={t("security.dismiss")} title={t("security.dismiss")} onClick={() => setHidden(true)}>
        <X className="icon" aria-hidden="true" />
      </button>
    </div>
  );
}
