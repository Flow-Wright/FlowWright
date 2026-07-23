import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNotificationStore } from "../lib/notifications";
import { BeaverBadge, type BeaverTone } from "./BeaverBadge";

/** Map each toast kind to the beaver's semantic tone. */
const TOAST_TONE: Record<string, BeaverTone> = {
  error: "danger",
  success: "success",
  info: "info",
};

export function Notifications(): JSX.Element {
  const { t } = useTranslation("common");
  const notifications = useNotificationStore((s) => s.notifications);
  const dismiss = useNotificationStore((s) => s.dismiss);
  return (
    <div className="notifications" aria-live="polite" aria-atomic="false">
      {notifications.map((n) => {
          const tone = TOAST_TONE[n.kind] ?? "info";
          return (
            <div
              key={n.id}
              className={`toast ${n.kind}`}
            >
              <span className={`toast-beaver react-${tone}`}>
                <BeaverBadge tone={tone} size="toast" />
              </span>
              <span className="toast-message">{n.message}</span>
              <button type="button" aria-label={t("accessibility.dismissNotification")} onClick={() => dismiss(n.id)}>
                <X className="icon" aria-hidden="true" />
              </button>
            </div>
          );
        })}
    </div>
  );
}
