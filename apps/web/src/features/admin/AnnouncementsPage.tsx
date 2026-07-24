/**
 * Admin list of instance-wide announcement banners: shows every announcement with
 * its level, target, and enabled state, and links to the dedicated editor routes
 * (`/admin/announcements/new` and `/:id/edit`) for authoring. Delete happens
 * inline. Writes require `settings:admin` (enforced server-side); this page is only
 * reachable from the admin shell.
 */
import { useTranslation } from "react-i18next";
import { Pencil, Trash2 } from "lucide-react";
import { PageHeader } from "../../shared/ui/PageHeader";
import { Button } from "../../shared/ui/Button";
import { RichText } from "../../shared/ui/RichText";
import { EmptyState } from "../../shared/ui/EmptyState";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { useAnnouncementsQuery, useDeleteAnnouncementMutation } from "../../shared/lib/query";
import type { AnnouncementDto } from "@flowwright/api-contract";

export function AnnouncementsPage(): JSX.Element {
  const { t } = useTranslation("settings");
  const confirm = useConfirm();
  const { data } = useAnnouncementsQuery();
  const remove = useDeleteAnnouncementMutation();

  const del = async (a: AnnouncementDto): Promise<void> => {
    if (await confirm({ title: t("announcements.deleteTitle"), body: t("announcements.deleteBody"), confirmLabel: t("announcements.delete"), danger: true })) {
      remove.mutate(a.id);
    }
  };

  const announcements = data ?? [];
  return (
    <div className="page">
      <PageHeader
        title={t("announcements.title")}
        subtitle={t("announcements.subtitle")}
        actions={<Button variant="primary" to="/admin/announcements/new">{t("announcements.new")}</Button>}
      />

      {announcements.length === 0 ? (
        <EmptyState
          title={t("announcements.emptyTitle")}
          description={t("announcements.emptyBody")}
          actions={<Button variant="primary" to="/admin/announcements/new">{t("announcements.new")}</Button>}
        />
      ) : (
        <ul className="announcement-list">
          {announcements.map((a) => (
            <li key={a.id} className={`announcement-row ${a.enabled ? "" : "is-disabled"}`}>
              <span className={`announcement-dot announcement-${a.level}`} aria-hidden="true" />
              <div className="announcement-row-body">
                {a.title !== null && a.title !== "" && <div className="announcement-title">{a.title}</div>}
                <RichText html={a.body} />
              </div>
              <span className="announcement-row-meta">
                {a.targetRoles.length > 0 && <span className="pill">{a.targetRoles.map((r) => t(`announcements.role_${r}`)).join(", ")}</span>}
                {!a.enabled && <span className="pill">{t("announcements.disabledBadge")}</span>}
              </span>
              <div className="announcement-row-actions">
                <Button variant="ghost" size="sm" iconOnly aria-label={t("announcements.edit")} to={`/admin/announcements/${encodeURIComponent(a.id)}/edit`}><Pencil className="icon" /></Button>
                <Button variant="ghost" size="sm" iconOnly aria-label={t("announcements.delete")} onClick={() => void del(a)}><Trash2 className="icon" /></Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
