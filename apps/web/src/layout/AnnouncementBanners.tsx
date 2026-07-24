/**
 * Instance-wide announcement banners, shown to every signed-in user below the top
 * bar. Content is admin-authored Markdown (rendered inert — see {@link Markdown}).
 * Dismissal is per-device: we store the announcement's `updatedAt` in localStorage,
 * so an edit (which bumps `updatedAt`) re-shows a previously dismissed banner. No
 * server-side per-user read state.
 */
import { useState } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useActiveAnnouncementsQuery } from "../shared/lib/query";
import { RichText } from "../shared/ui/RichText";

const DISMISS_PREFIX = "fw.announcement.dismissed.";

function isDismissed(id: string, updatedAt: number): boolean {
  try {
    return localStorage.getItem(DISMISS_PREFIX + id) === String(updatedAt);
  } catch {
    return false;
  }
}

export function AnnouncementBanners(): JSX.Element | null {
  const { t } = useTranslation("shell");
  const { data } = useActiveAnnouncementsQuery();
  // A render-tick counter so dismissing (a localStorage write) re-filters the list.
  const [, bump] = useState(0);
  const visible = (data ?? []).filter((a) => !(a.dismissible && isDismissed(a.id, a.updatedAt)));
  if (visible.length === 0) return null;
  return (
    <>
      {visible.map((a) => (
        <div key={a.id} className={`announcement-banner announcement-${a.level}`} role="status">
          <div className="announcement-body">
            {a.title !== null && a.title !== "" && <div className="announcement-title">{a.title}</div>}
            <RichText html={a.body} />
          </div>
          {a.dismissible && (
            <button
              type="button"
              className="announcement-dismiss"
              aria-label={t("announcements.dismiss")}
              title={t("announcements.dismiss")}
              onClick={() => {
                try {
                  localStorage.setItem(DISMISS_PREFIX + a.id, String(a.updatedAt));
                } catch {
                  /* ignore */
                }
                bump((n) => n + 1);
              }}
            >
              <X className="icon" aria-hidden="true" />
            </button>
          )}
        </div>
      ))}
    </>
  );
}
