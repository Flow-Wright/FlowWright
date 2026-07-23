/**
 * The caller's role/mode as a small badge, so the current authority is visible
 * wherever destructive/admin actions appear. An
 * open server is shown as the implicit admin it is, but flagged as insecure.
 */
import type { MeDto } from "@flowwright/api-contract";
import { useTranslation } from "react-i18next";

export function RoleBadge({ me }: { me: MeDto | undefined }): JSX.Element {
  const { t } = useTranslation("auth");
  if (me === undefined) return <span className="badge">{t("role.signedOut")}</span>;
  if (me.open) return <span className="badge warn" title={t("role.openTitle")}>{t("role.openAdmin")}</span>;
  if (!me.authenticated) return <span className="badge">{t("role.signedOut")}</span>;
  return <span className="badge ok">{me.role}</span>;
}
