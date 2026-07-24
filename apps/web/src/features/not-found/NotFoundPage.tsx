import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, LayoutGrid, Search } from "lucide-react";
import { MascotImage } from "../../shared/ui/MascotImage";
import { useTranslation } from "react-i18next";

/**
 * 404 recovery screen with a centred hero and the beaver mascot standing in for
 * the "0" of "404". It echoes the
 * attempted path echoed in a mono chip, and two recovery actions. Themed
 * light/dark via the --nf-* tokens in styles.css.
 */
export function NotFoundPage(): JSX.Element {
  const { t } = useTranslation("auth");
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <div className="nf">
      <div className="nf__glow" aria-hidden="true" />

      <div className="nf__digits" aria-hidden="true">
        <span className="nf__4">4</span>
        <MascotImage alt="0" className="nf__zero" sizes="128px" />
        <span className="nf__4">4</span>
      </div>

      <h1 className="nf__title">{t("notFound.title")}</h1>
      <p className="nf__sub">{t("notFound.description")}</p>

      <div className="nf__path">
        <Search className="icon" aria-hidden="true" />
        <span>{pathname}</span>
      </div>

      <div className="nf__actions">
        <button type="button" className="nf__btn nf__btn--primary" onClick={() => navigate("/")}>
          <LayoutGrid className="icon" aria-hidden="true" />
          {t("notFound.dashboard")}
        </button>
        <button type="button" className="nf__btn nf__btn--ghost" onClick={() => navigate(-1)}>
          <ArrowLeft className="icon" aria-hidden="true" />
          {t("notFound.back")}
        </button>
      </div>
    </div>
  );
}
