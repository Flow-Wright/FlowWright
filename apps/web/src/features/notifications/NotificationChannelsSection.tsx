/** Workspace-settings section: outbound webhook notification channels
 * Rendered only for workspace admins; the webhook URL is
 * write-only, so the edit form leaves it blank to keep the stored value. */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { BellRing, X } from "lucide-react";
import { Button } from "../../shared/ui/Button";
import { Modal } from "../../shared/ui/Modal";
import { Pill } from "../../shared/ui/Pill";
import { Select } from "../../shared/ui/Select";
import { EmptyState } from "../../shared/ui/EmptyState";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { fmtAgo } from "../../shared/lib/util";
import type { NotificationChannelDto, NotificationChannelFormat, NotificationChannelWriteBody } from "../../shared/lib/api";
import {
  useCreateNotificationChannelMutation,
  useDeleteNotificationChannelMutation,
  useTestNotificationChannelMutation,
  useUpdateNotificationChannelMutation,
  useWorkspaceNotificationChannelsQuery,
} from "../../shared/lib/query";

const FORMATS: NotificationChannelFormat[] = ["generic", "slack", "teams"];
// Deliverable event types (security events never reach channels).
const EVENT_TYPES = ["run.failed", "run.succeeded", "workspace.member.added", "workspace.member.role_changed"];

function ChannelForm({
  channel,
  pending,
  onSubmit,
  onCancel,
}: {
  /** Present when editing; absent when creating. */
  channel?: NotificationChannelDto;
  pending: boolean;
  onSubmit: (body: NotificationChannelWriteBody) => void;
  onCancel: () => void;
}): JSX.Element {
  const { t } = useTranslation(["notifications", "common"]);
  const [name, setName] = useState(channel?.name ?? "");
  const [url, setUrl] = useState("");
  const [format, setFormat] = useState<NotificationChannelFormat>(channel?.format ?? "generic");
  const [events, setEvents] = useState<string[]>(channel?.events ?? []);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const editing = channel !== undefined;
  const urlValid = /^https?:\/\/\S+$/.test(url);
  const valid = name.trim() !== "" && (editing ? url === "" || urlValid : urlValid);

  const submit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!valid) return;
    onSubmit({ name: name.trim(), format, events, enabled, ...(url !== "" ? { url } : {}) });
  };

  return (
    <form className="fmodal" onSubmit={submit}>
      <div className="fmodal-head">
        <span className="fmodal-glyph" aria-hidden="true"><BellRing className="icon" /></span>
        <h3 className="fmodal-title" id="ntf-channel-title">{editing ? t("channels.editTitle") : t("channels.addTitle")}</h3>
        <button type="button" className="fmodal-x" onClick={onCancel} aria-label={t("actions.close", { ns: "common" })}><X className="icon" aria-hidden="true" /></button>
      </div>

      <div className="fmodal-body">
        <label className="field">
          <span>{t("channels.name")}</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t("channels.namePlaceholder")} aria-label={t("channels.name")} />
        </label>

        <label className="field">
          <span>{t("channels.url")}</span>
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={t("channels.urlPlaceholder")}
            aria-label={t("channels.url")}
          />
          <span className="field-hint">{editing ? t("channels.urlKeepHint") : t("channels.urlHint")}</span>
        </label>

        <label className="field">
          <span>{t("channels.format")}</span>
          <Select
            value={format}
            onChange={(v) => setFormat(v as NotificationChannelFormat)}
            options={FORMATS.map((f) => ({ value: f, label: t(`channels.formats.${f}` as "channels.formats.generic") }))}
            ariaLabel={t("channels.format")}
          />
        </label>

        <label className="field">
          <span>{t("channels.events")}</span>
          <Select
            multi
            value={events}
            onChange={setEvents}
            options={EVENT_TYPES.map((e) => ({ value: e, label: t(`channels.eventTypes.${e}` as "channels.eventTypes.run.failed") }))}
            placeholder={t("channels.allEvents")}
            ariaLabel={t("channels.events")}
          />
          <span className="field-hint">{t("channels.eventsHint")}</span>
        </label>

        <label className="field" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>{t("channels.enabled")}</span>
        </label>
      </div>

      <div className="fmodal-foot">
        <Button variant="secondary" onClick={onCancel}>{t("actions.cancel", { ns: "common" })}</Button>
        <Button type="submit" variant="primary" disabled={!valid || pending} loading={pending}>
          {editing ? t("channels.save") : t("channels.add")}
        </Button>
      </div>
    </form>
  );
}

export function NotificationChannelsSection({ workspaceId }: { workspaceId: string }): JSX.Element {
  const { t } = useTranslation("notifications");
  const confirm = useConfirm();
  const channels = useWorkspaceNotificationChannelsQuery(workspaceId, true);
  const create = useCreateNotificationChannelMutation(workspaceId);
  const update = useUpdateNotificationChannelMutation(workspaceId);
  const remove = useDeleteNotificationChannelMutation(workspaceId);
  const test = useTestNotificationChannelMutation(workspaceId);
  // null = closed, "new" = create, otherwise the channel being edited.
  const [modal, setModal] = useState<"new" | NotificationChannelDto | null>(null);

  const rows = channels.data ?? [];

  return (
    <section className="fcard-section">
      <div className="fcard-head">
        {t("channels.title")}
        <Button variant="secondary" size="sm" style={{ marginLeft: "auto" }} onClick={() => setModal("new")}>{t("channels.add")}</Button>
      </div>
      <div className="fcard-body">
        <p className="profile-hint" style={{ marginTop: 0 }}>{t("channels.help")}</p>
        {rows.length === 0 ? (
          <EmptyState
            size="compact"
            title={t("channels.emptyTitle")}
            description={t("channels.emptyDescription")}
            actions={<Button variant="primary" size="sm" onClick={() => setModal("new")}>{t("channels.add")}</Button>}
          />
        ) : (
          <div className="profile-rows">
            {rows.map((c) => (
              <div className="fcard-row" key={c.id}>
                <span className="k">{c.name}</span>
                <span className="v">
                  <Pill status={c.format} />{" "}
                  {!c.enabled
                    ? t("channels.disabled")
                    : c.lastError !== null
                      ? <span style={{ color: "var(--fail)" }}>{t("channels.lastError", { error: c.lastError })}</span>
                      : c.lastDeliveryAt !== null
                        ? t("channels.lastDelivery", { when: fmtAgo(c.lastDeliveryAt) })
                        : t("channels.neverDelivered")}
                </span>
                <Button variant="ghost" size="sm" onClick={() => setModal(c)}>{t("channels.edit")}</Button>
                <Button variant="ghost" size="sm" disabled={test.isPending} onClick={() => test.mutate(c.id)}>{t("channels.test")}</Button>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={remove.isPending}
                  onClick={() => {
                    void confirm({ title: t("channels.deleteTitle", { name: c.name }), body: t("channels.deleteBody"), danger: true })
                      .then((ok) => { if (ok) remove.mutate(c.id); });
                  }}
                >
                  {t("channels.delete")}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {modal !== null && (
        <Modal labelledBy="ntf-channel-title" onClose={() => setModal(null)}>
          <ChannelForm
            {...(modal === "new" ? {} : { channel: modal })}
            pending={create.isPending || update.isPending}
            onCancel={() => setModal(null)}
            onSubmit={(body) => {
              const done = { onSuccess: () => setModal(null) };
              if (modal === "new") create.mutate(body, done);
              else update.mutate({ channelId: modal.id, body }, done);
            }}
          />
        </Modal>
      )}
    </section>
  );
}
