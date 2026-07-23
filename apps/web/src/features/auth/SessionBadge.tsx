/**
 * Compact session state: who you are, your authority, and a recovery action when
 * the browser session is missing/rejected.
 */
import { Link } from "react-router-dom";
import type { UseQueryResult } from "@tanstack/react-query";
import type { MeDto } from "@flowwright/api-contract";
import { ApiRequestError } from "../../shared/lib/api";
import { RoleBadge } from "./RoleBadge";
import { useTranslation } from "react-i18next";

export function SessionBadge({ me }: { me: UseQueryResult<MeDto> }): JSX.Element {
  const { t } = useTranslation("auth");
  if (me.isLoading) return <div className="session-status">{t("session.checking")}</div>;

  if (me.error instanceof ApiRequestError && me.error.status === 401) {
    return <div className="session-status warn">{t("session.required")} · <Link to="/login">{t("session.signIn")}</Link></div>;
  }
  if (me.error) return <div className="session-status warn">{t("session.unavailable")}</div>;

  const data = me.data;
  if (data === undefined) return <div className="session-status">{t("session.unknown")}</div>;
  if (data.open) return <div className="session-status"><RoleBadge me={data} /></div>;
  if (data.authenticated) {
    return <div className="session-status ok">{data.name ?? data.id ?? t("session.authenticated")} <RoleBadge me={data} /></div>;
  }
  return <div className="session-status">{t("session.signedOut")} · <Link to="/login">{t("session.signIn")}</Link></div>;
}
