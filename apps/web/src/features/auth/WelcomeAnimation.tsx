import { ArrowRight } from "lucide-react";
import { MascotImage } from "../../shared/ui/MascotImage";
import { useTranslation } from "react-i18next";

/** Custom 8-point sparkle; intentionally not a Lucide glyph. */
function Sparkle({ className, size, left, top, tone, delay }: { className: string; size: number; left: string; top: string; tone: "warm" | "cool"; delay: string }): JSX.Element {
  return (
    <svg
      className={className}
      data-tone={tone}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      style={{ left, top, animationDelay: delay }}
      aria-hidden="true"
    >
      <path d="M12 0 L14 9 L23 12 L14 15 L12 24 L10 15 L1 12 L10 9 Z" />
    </svg>
  );
}

const DOTS = [
  { left: "16%", top: "24%", size: 10, tone: "warm", dur: "5.5s" },
  { left: "82%", top: "30%", size: 14, tone: "cool", dur: "6.4s" },
  { left: "24%", top: "70%", size: 8, tone: "cool", dur: "5s" },
  { left: "76%", top: "66%", size: 11, tone: "warm", dur: "7s" },
  { left: "88%", top: "52%", size: 7, tone: "cool", dur: "6s" },
] as const;

/**
 * First-run welcome — a full-screen animated scene shown once before the setup
 * wizard. The beaver
 * "wakes" (rises with a squash/stretch), a glow blooms, sparkles twinkle, then the
 * title, subtitle, and "Get started" CTA rise in. The entrance plays once and
 * settles; the CTA hands off to the wizard. Themed
 * light/dark via the shared `.fw-setup` tokens; `--w-*` add the welcome-only accents.
 */
export function WelcomeAnimation({ leaving, onGetStarted }: { leaving: boolean; onGetStarted: () => void }): JSX.Element {
  const { t } = useTranslation("auth");
  return (
    <div className={`fw-setup fw-welcome ${leaving ? "is-leaving" : ""}`}>
      {DOTS.map((d, i) => (
        <span key={i} className="fw-welcome__dot" data-tone={d.tone} style={{ left: d.left, top: d.top, width: d.size, height: d.size, animationDuration: d.dur }} />
      ))}

      <div className="fw-welcome__scene">
        <div className="fw-welcome__stage">
          <div className="fw-welcome__glow" />
          <div className="fw-welcome__dust" />
          <Sparkle className="fw-welcome__spark" size={22} left="14%" top="8%" tone="warm" delay="0s" />
          <Sparkle className="fw-welcome__spark" size={15} left="82%" top="16%" tone="cool" delay=".13s" />
          <Sparkle className="fw-welcome__spark" size={18} left="88%" top="52%" tone="warm" delay=".26s" />
          <Sparkle className="fw-welcome__spark" size={13} left="6%" top="48%" tone="cool" delay=".36s" />
          <MascotImage className="fw-welcome__beaver" alt={t("mascotAlt")} sizes="190px" />
        </div>
        <div className="fw-welcome__shadow" />

        <h1 className="fw-welcome__title">{t("welcome.title")}</h1>
        <div className="fw-welcome__rule" />
        <p className="fw-welcome__sub">{t("welcome.subtitle")}</p>

        <button type="button" className="fw-welcome__cta" onClick={onGetStarted}>
          {t("welcome.start")}
          <ArrowRight className="icon" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
