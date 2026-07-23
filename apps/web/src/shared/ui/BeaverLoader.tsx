/**
 * Branded loading indicator ("FlowWright App Loader" design): the beaver mascot
 * bobbing inside a pulsing halo with a rotating accent ring. Three variants:
 *
 * - `page`   — full-screen boot/auth-gate loader: haloed beaver + sparkles +
 *              rotating status message + an indeterminate progress bar.
 * - `panel`  — fills a content area while a data view loads (the StateView default).
 * - `inline` — a compact row: small beaver + message + bouncing dots.
 *
 * Colour comes entirely from the shared tokens, so one class set covers both
 * themes. Animation is CSS-driven and disabled under `prefers-reduced-motion`;
 * the page variant additionally freezes its message rotation.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MascotImage } from "./MascotImage";
import { useReducedMotion } from "../lib/use-reduced-motion";

export type BeaverLoaderVariant = "page" | "panel" | "inline";

/** The star twinkles flanking the beaver (page variant only). */
const SPARK_PATH = "M12 0 L14 9 L23 12 L14 15 L12 24 L10 15 L1 12 L10 9 Z";

function Orb({ variant }: { variant: BeaverLoaderVariant }): JSX.Element {
  return (
    <div className="bvl__orb">
      <div className="bvl__halo" />
      <div className="bvl__ring" />
      {variant === "page" && (
        <>
          <svg className="bvl__spark bvl__spark--1" viewBox="0 0 24 24" aria-hidden="true"><path d={SPARK_PATH} /></svg>
          <svg className="bvl__spark bvl__spark--2" viewBox="0 0 24 24" aria-hidden="true"><path d={SPARK_PATH} /></svg>
        </>
      )}
      <MascotImage className="bvl__beaver" sizes={variant === "page" ? "172px" : "82px"} />
    </div>
  );
}

/** Session flag: the full mascot splash shows once per browser session. */
function isColdStart(): boolean {
  try {
    return sessionStorage.getItem("fw.booted") === null;
  } catch {
    return true;
  }
}

function PageLoader(): JSX.Element {
  const { t } = useTranslation("common");
  const reduced = useReducedMotion();
  const messages = t("loader.messages", { returnObjects: true }) as string[];
  const [step, setStep] = useState(0);
  const [cold] = useState(isColdStart);

  useEffect(() => {
    try {
      sessionStorage.setItem("fw.booted", "1");
    } catch {
      // sessionStorage unavailable — splash simply replays.
    }
  }, []);

  useEffect(() => {
    if (!cold || reduced || messages.length < 2) return undefined;
    const id = setInterval(() => setStep((s) => (s + 1) % messages.length), 1900);
    return () => clearInterval(id);
  }, [cold, reduced, messages.length]);

  // Warm loads within the same session get a quiet, instant loader instead of
  // replaying the full mascot splash.
  if (!cold) {
    return (
      <div className="bvl bvl--page bvl--quiet" role="status" aria-live="polite">
        <p className="bvl__msg">{t("status.loading")}</p>
      </div>
    );
  }

  return (
    <div className="bvl bvl--page" role="status" aria-live="polite">
      <span className="bvl__dot bvl__dot--a" aria-hidden="true" />
      <span className="bvl__dot bvl__dot--b" aria-hidden="true" />
      <span className="bvl__dot bvl__dot--c" aria-hidden="true" />
      <span className="bvl__dot bvl__dot--d" aria-hidden="true" />
      <div className="bvl__stage">
        <Orb variant="page" />
        <div className="bvl__shadow" aria-hidden="true" />
      </div>
      <p className="bvl__msg">{messages[step] ?? messages[0]}</p>
      <div className="bvl__bar" aria-hidden="true"><span className="bvl__bar-fill" /></div>
      <p className="bvl__caption">{t("loader.preparing")}</p>
    </div>
  );
}

export function BeaverLoader({ variant = "panel", message }: { variant?: BeaverLoaderVariant; message?: string }): JSX.Element {
  const { t } = useTranslation("common");
  if (variant === "page") return <PageLoader />;

  const text = message ?? t("status.loading");
  if (variant === "inline") {
    return (
      <div className="bvl bvl--inline" role="status" aria-live="polite">
        <Orb variant="inline" />
        <span className="bvl__msg">{text}</span>
        <span className="bvl__dots" aria-hidden="true">
          <span className="bvl__tick" /><span className="bvl__tick" /><span className="bvl__tick" />
        </span>
      </div>
    );
  }
  return (
    <div className="bvl bvl--panel" role="status" aria-live="polite">
      <Orb variant="panel" />
      <p className="bvl__msg">{text}</p>
    </div>
  );
}
