/** Admin user management. Gated to `users:admin`; non-admins are redirected. */
import { Navigate } from "react-router-dom";
import { useMeQuery } from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { AdminUsers } from "./AdminUsers";
import { SettingsSubPage } from "./widgets";
import { useTranslation } from "react-i18next";
import "../../styles/admin.css";

export function UsersSettings(): JSX.Element {
  const { t } = useTranslation("settings");
  const me = useMeQuery().data;
  if (me !== undefined && !can(me, "users:admin"))
    return <Navigate to="/admin/settings" replace />;
  return (
    <SettingsSubPage title={t("users.title")} subtitle={t("users.subtitle")}>
      <AdminUsers />
    </SettingsSubPage>
  );
}
