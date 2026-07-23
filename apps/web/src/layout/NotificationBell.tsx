/**
 * Top-bar notification bell: unread badge + a right-side drawer with the latest
 * notifications. The drawer portals to document.body (house rule for overlays)
 * behind a click-away scrim.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { Bell } from "lucide-react";
import { Button } from "../shared/ui/Button";
import { useTranslation } from "react-i18next";
import type { NotificationDto } from "@flowwright/api-contract";
import { useInboxQuery, useInboxPatchMutation, useMarkAllReadMutation, useUnreadCountQuery } from "../shared/lib/query";
import { formatRelativeTime } from "../i18n/format";
import { notifTitle } from "../features/notifications/render";

export function NotificationBell({ viewAllTo = "/notifications" }: { viewAllTo?: string }): JSX.Element {
  const { t } = useTranslation("notifications");
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  const unread = useUnreadCountQuery().data?.unread ?? 0;
  const inbox = useInboxQuery({ unread: true }, open);
  const patch = useInboxPatchMutation();
  const markAll = useMarkAllReadMutation();
  const items = (inbox.data?.pages[0]?.items ?? []).slice(0, 10);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent): void => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const openItem = (n: NotificationDto): void => {
    setOpen(false);
    if (n.readAt === null) patch.mutate({ id: n.id, body: { read: true } });
    // The global /runs/:id route resolves the run's workspace and redirects.
    if (n.actionType === "run" && n.actionTarget !== null) navigate(`/runs/${encodeURIComponent(n.actionTarget)}`);
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="tb-bell"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={unread > 0 ? t("bell.labelUnread", { count: unread }) : t("bell.label")}
        title={t("bell.label")}
        onClick={() => setOpen((o) => !o)}
      >
        <Bell className="icon" aria-hidden="true" />
        {unread > 0 && <span className="tb-bell-badge">{unread > 99 ? "99+" : unread}</span>}
      </button>

      {open && createPortal(
        <>
          <div className="tb-bell-scrim" onClick={() => setOpen(false)} />
          <aside className="tb-bell-drawer" role="dialog" aria-label={t("bell.title")}>
            <div className="tb-bell-head">
              <span>{t("bell.title")}</span>
              {unread > 0 && (
                <button type="button" className="tb-bell-action" onClick={() => markAll.mutate(undefined)} disabled={markAll.isPending}>
                  {t("bell.markAllRead")}
                </button>
              )}
            </div>
            {items.length === 0 ? (
              <div className="tb-bell-empty">{inbox.isLoading ? t("bell.loading") : t("bell.empty")}</div>
            ) : (
              <div className="tb-bell-list">
                {items.map((n) => (
                  <button key={n.id} type="button" className={`tb-bell-item ${n.readAt === null ? "unread" : ""}`} onClick={() => openItem(n)}>
                    <span className={`ntf-dot sev-${n.severity}`} aria-hidden="true" />
                    <span className="tb-bell-item-body">
                      <span className="tb-bell-item-title">{notifTitle(n)}</span>
                      <span className="tb-bell-item-time">{formatRelativeTime(n.createdAt)}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
            <div className="tb-bell-foot">
              <Button to={viewAllTo} variant="secondary" onClick={() => setOpen(false)}>{t("bell.viewAll")}</Button>
            </div>
          </aside>
        </>,
        document.body
      )}
    </>
  );
}
