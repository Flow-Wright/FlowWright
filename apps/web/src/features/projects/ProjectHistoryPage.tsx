/**
 * Project config revision history: every create/edit is snapshotted, so this tab
 * lists past configurations newest-first, shows which fields each revision changed
 * from the one before it, and lets an authorized user restore one (restore applies
 * the old snapshot as a new revision — history is never rewritten).
 */
import { useProjectOutlet } from "./ProjectLayout";
import { useProjectConfigVersionsQuery, useRestoreProjectConfigVersionMutation } from "../../shared/lib/query";
import { resolveState } from "../../shared/ui/StateView";
import { DataList } from "../../shared/ui/DataList";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Button } from "../../shared/ui/Button";
import { fmtTime } from "../../shared/lib/util";
import type { ProjectConfigVersionDto } from "@flowwright/api-contract";
import { RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";

type Config = ProjectConfigVersionDto["config"];

/** Field labels in display order — also the set diffed between revisions. */
const FIELDS: Array<{ key: keyof Config; label: string }> = [
  { key: "name", label: "name" },
  { key: "repo", label: "repo" },
  { key: "branch", label: "branch" },
  { key: "file", label: "file" },
  { key: "setup", label: "setup" },
  { key: "schedule", label: "schedule" },
  { key: "priority", label: "priority" },
  { key: "maxConcurrency", label: "maxConcurrency" },
  { key: "requiredLabels", label: "requiredLabels" },
  { key: "requiredCapabilities", label: "requiredCapabilities" },
  { key: "preferredLabels", label: "preferredLabels" },
];

/** Keys whose value differs between two configs (arrays compared by joined value). */
function changedKeys(cur: Config, prev: Config | null): Set<string> {
  const changed = new Set<string>();
  if (prev === null) return changed;
  for (const { key } of FIELDS) {
    const a = JSON.stringify(cur[key] ?? null);
    const b = JSON.stringify(prev[key] ?? null);
    if (a !== b) changed.add(key);
  }
  return changed;
}

export function ProjectHistoryPage(): JSX.Element {
  const { t } = useTranslation(["projects", "common"]);
  const { project, workspaceId, capabilities } = useProjectOutlet();
  const confirm = useConfirm();
  const query = useProjectConfigVersionsQuery(workspaceId, project.id);
  const restore = useRestoreProjectConfigVersionMutation(workspaceId, project.id);
  const versions = query.data ?? [];

  async function onRestore(v: ProjectConfigVersionDto): Promise<void> {
    const ok = await confirm({
      title: t("history.restoreTitle"),
      body: t("history.restoreBody", { name: project.name }),
      confirmLabel: t("history.restore"),
      info: true,
    });
    if (!ok) return;
    try { await restore.mutateAsync(v.seq); } catch { /* needs admin */ }
  }

  return (
    <div className="pd-card">
      <DataList
        className="pcv-list"
        items={versions}
        itemKey={(v) => String(v.seq)}
        state={resolveState({ isLoading: query.isLoading, error: query.error, isEmpty: versions.length === 0, messages: { loading: t("history.loading"), empty: t("history.empty"), error: t("history.loadError") } })}
        renderItem={(v) => {
          const i = versions.indexOf(v);
          // versions are newest-first, so the "previous" revision is the next index.
          const prev = versions[i + 1]?.config ?? null;
          const changed = changedKeys(v.config, prev);
          const isLatest = i === 0;
          return (
            <>
              <div className="pcv-head">
                <span className="pcv-actor">{v.actor}</span>
                <span className="pcv-sep">·</span>
                <span className="pcv-time">{fmtTime(v.at)}</span>
                {isLatest && <span className="pcv-badge">{t("history.current")}</span>}
                <span className="pcv-spacer" />
                {capabilities.updateProject && !isLatest && (
                  <Button variant="secondary" disabled={restore.isPending} onClick={() => void onRestore(v)}>
                    <RotateCcw className="icon" aria-hidden="true" /> {t("history.restore")}
                  </Button>
                )}
              </div>
              <div className="pcv-changes">
                {prev === null ? (
                  <span className="pcv-initial">{t("history.initial")}</span>
                ) : changed.size === 0 ? (
                  <span className="pcv-initial">{t("history.noChanges")}</span>
                ) : (
                  FIELDS.filter((f) => changed.has(f.key)).map((f) => (
                    <span key={f.key} className="pcv-chip">{f.label}</span>
                  ))
                )}
              </div>
            </>
          );
        }}
      />
    </div>
  );
}
