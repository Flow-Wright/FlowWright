/**
 * Full-screen unreachable-server recovery. When
 * /api/me fails with a network error (not an HTTP status), the whole app is
 * taken over by this view, which auto-retries on a short loop and recovers the
 * moment the control plane answers again. Themed light/dark via --sd-* tokens.
 */
import { useEffect, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { MeDto } from "@flowwright/api-contract";
import { RotateCw, WifiOff } from "lucide-react";
import { MascotImage } from "../../shared/ui/MascotImage";
import { fmtAgo } from "../../shared/lib/util";
import { useTranslation } from "react-i18next";
import { i18n } from "../../i18n";

const RETRY_SECONDS = 5;

/** Best-effort label for a fetch failure (the browser hides the real errno). */
function errorLabel(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return i18n.t("systemDown.connectionRefused", { ns: "auth" });
}

export function SystemDown({ me }: { me: UseQueryResult<MeDto> }): JSX.Element {
  const { t } = useTranslation("auth");
  const [left, setLeft] = useState(RETRY_SECONDS);
  // Re-render once a second so the countdown and the "checked … ago" line stay live.
  const [, setTick] = useState(0);

  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Drive the auto-retry: count down, then refetch and reset. Pause the countdown
  // while a fetch is already in flight so it doesn't stack requests.
  useEffect(() => {
    if (me.isFetching) return;
    if (left <= 0) {
      void me.refetch();
      setLeft(RETRY_SECONDS);
      return;
    }
    const id = window.setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => window.clearTimeout(id);
  }, [left, me.isFetching, me]);

  const retryNow = (): void => {
    setLeft(RETRY_SECONDS);
    void me.refetch();
  };

  return (
    <div className="sysdown">
      <div className="sysdown__brand">
        <MascotImage sizes="32px" />
        <span>FlowWright</span>
      </div>
      <div className="sysdown__glow" aria-hidden="true" />

      <div className="sysdown__mascot-wrap">
        <MascotImage className="sysdown__mascot" sizes="104px" />
        <span className="sysdown__badge" aria-hidden="true">
          <WifiOff className="icon" />
        </span>
      </div>

      <h1 className="sysdown__title">{t("systemDown.title")}</h1>
      <p className="sysdown__sub">{t("systemDown.description")}</p>

      <div className="sysdown__status" role="status">
        <span className="sysdown__spinner" aria-hidden="true" />
        {me.isFetching ? t("systemDown.reconnecting") : t("systemDown.nextAttempt", { count: left })}
      </div>

      <div className="sysdown__err">
        <span className="sysdown__dot" aria-hidden="true" />
        {/* i18n-ignore -- HTTP method and endpoint diagnostic */}
        GET /api/me · {errorLabel(me.error)}
      </div>

      <div className="sysdown__actions">
        <button type="button" className="sysdown__btn sysdown__btn--primary" onClick={retryNow} disabled={me.isFetching}>
          <RotateCw className="icon" aria-hidden="true" />
          {me.isFetching ? t("systemDown.retrying") : t("systemDown.retry")}
        </button>
      </div>

      <div className="sysdown__foot">
        {me.dataUpdatedAt > 0 ? t("systemDown.lastConnected", { time: fmtAgo(me.dataUpdatedAt) }) : t("systemDown.notConnected")}
        {me.errorUpdatedAt > 0 ? t("systemDown.checked", { time: fmtAgo(me.errorUpdatedAt) }) : ""}
      </div>
    </div>
  );
}
