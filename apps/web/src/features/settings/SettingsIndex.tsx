/**
 * Settings as a single page with a horizontal tab bar. Each tab is a section,
 * deep-linkable at
 * `/admin/settings/<section>`; the bare `/admin/settings` shows Server. The
 * open-server warning stays prominent above the tabs.
 */
import { Link, Navigate, useParams } from "react-router-dom";
import { useConfigQuery } from "../../shared/lib/query";
import { ServerSettings } from "./ServerSettings";
import { SecuritySettings } from "./SecuritySettings";
import { StorageSettings } from "./StorageSettings";
import { WorkersSettings } from "./WorkersSettings";
import "../../styles/admin.css";
import { AppearanceSettings } from "./AppearanceSettings";
import { useTranslation } from "react-i18next";

const SECTIONS: Record<string, () => JSX.Element> = {
  server: ServerSettings,
  security: SecuritySettings,
  storage: StorageSettings,
  // Worker identities live inside the Workers section, so the
  // old `/admin/settings/worker-identities` deep-link resolves to Workers too.
  workers: WorkersSettings,
  "worker-identities": WorkersSettings,
  appearance: AppearanceSettings,
};

export function SettingsIndex(): JSX.Element {
  const { t } = useTranslation("settings");
  const { section } = useParams();
  const config = useConfigQuery().data;

  // Users moved to the standalone /admin/users page; keep the old deep-link working.
  if (section === "users") return <Navigate to="/admin/users" replace />;

  const tabs = [
    { id: "server", label: t("tabs.server") },
    { id: "security", label: t("tabs.security") },
    { id: "storage", label: t("tabs.storage") },
    { id: "workers", label: t("tabs.workers") },
    { id: "appearance", label: t("tabs.appearance") },
  ];

  // Fall back to Server when the route has no (or an unknown) section. The
  // worker-identities alias highlights the Workers tab.
  const visible = (id: string | undefined): id is string =>
    id !== undefined && id in SECTIONS;
  const active = visible(section) ? section : "server";
  const activeTab = active === "worker-identities" ? "workers" : active;
  const Section = SECTIONS[active] ?? ServerSettings;

  return (
    <div>
      {config?.auth.open === true && (
        <div className="set-warn" role="alert">
          <strong>{t("openServer.title")}</strong> {t("openServer.description")}{" "}
          {t("openServer.restart")}
        </div>
      )}

      <nav className="set-tabs" aria-label={t("tabs.label")}>
        {tabs.map((t) => (
          <Link
            key={t.id}
            to={`/admin/settings/${t.id}`}
            className={`set-tab ${activeTab === t.id ? "active" : ""}`}
          >
            {t.label}
          </Link>
        ))}
      </nav>

      <div className="settings-section">
        <Section />
      </div>
    </div>
  );
}
