/**
 * Dedicated announcement editor at `/admin/announcements/new` and
 * `/admin/announcements/:id/edit`. A focused two-column layout — form on the left,
 * a true-to-life live banner preview on the right (the exact `.announcement-banner`
 * every signed-in user sees). Surfaces the schedule window (startsAt/endsAt) that
 * the write contract already supports. Writes require `settings:admin` (server-side).
 */
import { useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Send, Trash2 } from "lucide-react";
import { PageHeader } from "../../shared/ui/PageHeader";
import { Button } from "../../shared/ui/Button";
import { Switch } from "../../shared/ui/Switch";
import { RichText } from "../../shared/ui/RichText";
import { RichTextEditor } from "../../shared/ui/RichTextEditor";
import { BeaverLoader } from "../../shared/ui/BeaverLoader";
import { EmptyState } from "../../shared/ui/EmptyState";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import {
  useAnnouncementsQuery,
  useCreateAnnouncementMutation,
  useUpdateAnnouncementMutation,
  useDeleteAnnouncementMutation,
} from "../../shared/lib/query";
import type { AnnouncementDto } from "@flowwright/api-contract";
import type { AnnouncementWriteBody } from "../../shared/lib/api";

type Level = "info" | "warning" | "critical";
type Role = "admin" | "member" | "viewer";
const LEVELS: Level[] = ["info", "warning", "critical"];
const ROLES: Role[] = ["admin", "member", "viewer"];

interface Draft {
  title: string;
  body: string;
  level: Level;
  enabled: boolean;
  dismissible: boolean;
  priority: number;
  targetRoles: Role[];
  startsAt: number | null;
  endsAt: number | null;
}

function toDraft(a: AnnouncementDto): Draft {
  return { title: a.title ?? "", body: a.body, level: a.level, enabled: a.enabled, dismissible: a.dismissible, priority: a.priority, targetRoles: a.targetRoles, startsAt: a.startsAt, endsAt: a.endsAt };
}
function emptyDraft(): Draft {
  return { title: "", body: "", level: "info", enabled: true, dismissible: true, priority: 0, targetRoles: [], startsAt: null, endsAt: null };
}
// Tiptap serializes an empty doc to "<p></p>" — treat that as blank.
function isBlank(html: string): boolean {
  return html.replace(/<[^>]*>/g, "").trim() === "";
}
// <input type="datetime-local"> <-> epoch ms, in the browser's local timezone.
function epochToLocalInput(ms: number | null): string {
  if (ms === null) return "";
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function localInputToEpoch(value: string): number | null {
  if (value === "") return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

export function AnnouncementEditorPage(): JSX.Element {
  const { t } = useTranslation("settings");
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const editing = id !== undefined;

  const { data, isPending } = useAnnouncementsQuery();
  const existing = editing ? (data ?? []).find((a) => a.id === id) : undefined;

  const create = useCreateAnnouncementMutation();
  const update = useUpdateAnnouncementMutation();
  const remove = useDeleteAnnouncementMutation();

  // Seed the draft once the target is known (or immediately for new). `key` on the
  // component instance (route param) guarantees a fresh mount between new/edit.
  const [draft, setDraft] = useState<Draft | null>(editing ? null : emptyDraft());
  const model = draft ?? (existing ? toDraft(existing) : null);

  const backToList = (): void => { void navigate("/admin/announcements"); };

  if (editing && isPending && model === null) return <BeaverLoader variant="page" />;
  if (editing && model === null) {
    return (
      <div className="page">
        <PageHeader
          breadcrumbs={[{ label: t("announcements.breadcrumbRoot"), to: "/admin" }, { label: t("announcements.title"), to: "/admin/announcements" }, { label: t("announcements.editTitle") }]}
          title={t("announcements.editTitle")}
        />
        <EmptyState title={t("announcements.notFoundTitle")} description={t("announcements.notFoundBody")} actions={<Button variant="primary" to="/admin/announcements">{t("announcements.backToList")}</Button>} />
      </div>
    );
  }

  const m = model!; // non-null past the guards above
  const set = (patch: Partial<Draft>): void => setDraft({ ...m, ...patch });

  const save = (): void => {
    if (isBlank(m.body)) return;
    const body: AnnouncementWriteBody = {
      title: m.title.trim() === "" ? null : m.title.trim(),
      body: m.body,
      level: m.level,
      enabled: m.enabled,
      dismissible: m.dismissible,
      priority: m.priority,
      targetRoles: m.targetRoles,
      startsAt: m.startsAt,
      endsAt: m.endsAt,
    };
    if (editing) update.mutate({ id: id!, body }, { onSuccess: backToList });
    else create.mutate(body, { onSuccess: backToList });
  };

  const del = async (): Promise<void> => {
    if (await confirm({ title: t("announcements.deleteTitle"), body: t("announcements.deleteBody"), confirmLabel: t("announcements.delete"), danger: true })) {
      remove.mutate(id!, { onSuccess: backToList });
    }
  };

  const toggleRole = (role: Role): void => set({ targetRoles: m.targetRoles.includes(role) ? m.targetRoles.filter((r) => r !== role) : [...m.targetRoles, role] });

  return (
    <div className="page">
      <PageHeader
        breadcrumbs={[{ label: t("announcements.breadcrumbRoot"), to: "/admin" }, { label: t("announcements.title"), to: "/admin/announcements" }, { label: editing ? t("announcements.editTitle") : t("announcements.new") }]}
        title={editing ? t("announcements.editTitle") : t("announcements.new")}
        subtitle={editing ? t("announcements.subtitleEdit") : t("announcements.subtitleNew")}
      />

      <div className="announcement-editor-grid">
        <div className="announcement-editor-cols">
          {/* Content */}
          <section className="announcement-card">
            <div className="announcement-eyebrow">{t("announcements.sectionContent")}</div>
            <label className="field">
              <span className="field-label">{t("announcements.titleLabel")}</span>
              <input className="input" type="text" value={m.title} placeholder={t("announcements.titlePlaceholder")} onChange={(e) => set({ title: e.target.value })} />
            </label>
            <label className="field">
              <span className="field-label">{t("announcements.message")}</span>
              <RichTextEditor value={m.body} onChange={(html) => set({ body: html })} />
            </label>
          </section>

          {/* Appearance & behavior */}
          <section className="announcement-card">
            <div className="announcement-eyebrow">{t("announcements.sectionAppearance")}</div>
            <span className="field-label">{t("announcements.level")}</span>
            <div className="announcement-level-cards">
              {LEVELS.map((l) => (
                <button type="button" key={l} className={`announcement-level-card announcement-${l} ${m.level === l ? "is-selected" : ""}`} aria-pressed={m.level === l} onClick={() => set({ level: l })}>
                  <span className="announcement-level-head">
                    <span className={`announcement-dot announcement-${l}`} aria-hidden="true" />
                    {t(`announcements.level_${l}`)}
                  </span>
                  <span className="announcement-level-desc">{t(`announcements.levelDesc_${l}`)}</span>
                </button>
              ))}
            </div>
            <div className="announcement-editor-row">
              <label className="field announcement-priority-field">
                <span className="field-label">{t("announcements.priority")}</span>
                <input className="input" type="number" value={m.priority} onChange={(e) => set({ priority: Number(e.target.value) || 0 })} />
                <span className="muted announcement-hint">{t("announcements.priorityHint")}</span>
              </label>
              <div className="announcement-toggles">
                <div className="announcement-toggle-row">
                  <Switch checked={m.enabled} onChange={(v) => set({ enabled: v })} label={t("announcements.enabled")} />
                  <span>{t("announcements.enabled")}</span>
                </div>
                <div className="announcement-toggle-row">
                  <Switch checked={m.dismissible} onChange={(v) => set({ dismissible: v })} label={t("announcements.dismissible")} />
                  <span>{t("announcements.dismissible")}</span>
                </div>
              </div>
            </div>
          </section>

          {/* Audience */}
          <section className="announcement-card">
            <div className="announcement-eyebrow">{t("announcements.targeting")}</div>
            <p className="muted announcement-hint">{t("announcements.audienceHint")}</p>
            <div className="announcement-audience-chips">
              <button type="button" className={`announcement-chip ${m.targetRoles.length === 0 ? "is-selected" : ""}`} aria-pressed={m.targetRoles.length === 0} onClick={() => set({ targetRoles: [] })}>
                {t("announcements.everyone")}
              </button>
              {ROLES.map((r) => (
                <button type="button" key={r} className={`announcement-chip ${m.targetRoles.includes(r) ? "is-selected" : ""}`} aria-pressed={m.targetRoles.includes(r)} onClick={() => toggleRole(r)}>
                  {t(`announcements.role_${r}`)}
                </button>
              ))}
            </div>
          </section>

          {/* Schedule */}
          <section className="announcement-card">
            <div className="announcement-eyebrow">{t("announcements.sectionSchedule")}</div>
            <p className="muted announcement-hint">{t("announcements.scheduleHint")}</p>
            <div className="announcement-editor-row">
              <label className="field">
                <span className="field-label">{t("announcements.startsAt")}</span>
                <input className="input" type="datetime-local" value={epochToLocalInput(m.startsAt)} onChange={(e) => set({ startsAt: localInputToEpoch(e.target.value) })} />
              </label>
              <label className="field">
                <span className="field-label">{t("announcements.endsAt")}</span>
                <input className="input" type="datetime-local" value={epochToLocalInput(m.endsAt)} onChange={(e) => set({ endsAt: localInputToEpoch(e.target.value) })} />
              </label>
            </div>
          </section>
        </div>

        {/* Live preview (sticky) */}
        <aside className="announcement-preview-col">
          <div className="announcement-card announcement-preview-card">
            <div className="announcement-eyebrow">{t("announcements.livePreview")}</div>
            <div className={`announcement-banner announcement-${m.level} announcement-preview`} role="status">
              <div className="announcement-body">
                {m.title.trim() !== "" && <div className="announcement-title">{m.title}</div>}
                {isBlank(m.body) ? <span className="muted">{t("announcements.previewEmpty")}</span> : <RichText html={m.body} />}
              </div>
            </div>
          </div>
          <div className="announcement-card announcement-hints-card">
            <div className="announcement-eyebrow">{t("announcements.beforePublish")}</div>
            <ul className="announcement-hints">
              <li>{t("announcements.hintMessageRequired")}</li>
              <li>{t("announcements.hintPublishesNow")}</li>
            </ul>
          </div>
        </aside>
      </div>

      <div className="announcement-footer">
        <Button variant="primary" loading={create.isPending || update.isPending} disabled={isBlank(m.body)} onClick={save}>
          <Send className="icon" aria-hidden="true" /> {editing ? t("announcements.saveChanges") : t("announcements.publish")}
        </Button>
        <Button variant="ghost" onClick={backToList}>{t("announcements.cancel")}</Button>
        <span className="announcement-footer-spacer" />
        {editing ? (
          <Button variant="danger" loading={remove.isPending} onClick={() => void del()}>
            <Trash2 className="icon" aria-hidden="true" /> {t("announcements.delete")}
          </Button>
        ) : (
          <span className="muted announcement-hint">{isBlank(m.body) ? t("announcements.disabledUntilMessage") : ""}</span>
        )}
      </div>
    </div>
  );
}
