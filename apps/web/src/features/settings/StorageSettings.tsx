/** Storage usage + retention. Admins can edit the artifact quota and run GC. */
import { useEffect, useState } from "react";
import {
  useConfigQuery,
  useGcMutation,
  useMeQuery,
  useStorageQuery,
  useUpdateConfigMutation,
} from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import {
  SettingsSubPage,
  CollapsibleSection,
  Field,
  Yes,
  SourceHint,
} from "./widgets";
import { useTranslation } from "react-i18next";
import { formatBytes } from "../../i18n/format";

const MB = 1024 * 1024;

export function StorageSettings(): JSX.Element {
  const { t } = useTranslation(["settings", "common"]);
  const me = useMeQuery().data;
  const config = useConfigQuery().data;
  const storage = useStorageQuery().data;
  const gc = useGcMutation();
  const updateConfig = useUpdateConfigMutation();
  const confirm = useConfirm();
  const isAdmin = can(me, "settings:admin");

  const ret = config?.retention;
  // Edit quota in MB (blank = unlimited), keep-per-project and max-age in days
  // (blank/0 = unset). Sync the fields when config loads.
  const [quotaMb, setQuotaMb] = useState("");
  const [keep, setKeep] = useState("");
  const [maxAgeDays, setMaxAgeDays] = useState("");
  useEffect(() => {
    setQuotaMb(
      ret?.artifactQuotaBytes !== undefined
        ? String(Math.round(ret.artifactQuotaBytes / MB))
        : ""
    );
    setKeep(
      ret?.keepPerProject !== undefined ? String(ret.keepPerProject) : ""
    );
    setMaxAgeDays(ret?.maxAgeDays !== undefined ? String(ret.maxAgeDays) : "");
  }, [ret?.artifactQuotaBytes, ret?.keepPerProject, ret?.maxAgeDays]);

  async function saveRetention(): Promise<void> {
    const mb = Number(quotaMb);
    const k = Number(keep);
    const d = Number(maxAgeDays);
    const ok = await confirm({
      title: t("storage.saveTitle"),
      body: t("storage.saveBody"),
      confirmLabel: t("common:actions.save"),
    });
    if (!ok) return;
    updateConfig.mutate({
      retention: {
        artifactQuotaBytes:
          quotaMb.trim() === "" || !(mb > 0) ? null : Math.round(mb * MB),
        keepPerProject: keep.trim() === "" || !(k > 0) ? null : Math.floor(k),
        maxAgeDays: maxAgeDays.trim() === "" || !(d > 0) ? null : Math.floor(d),
      },
    });
  }

  return (
    <SettingsSubPage
      title={t("storage.title")}
      subtitle={t("storage.subtitle")}
    >
      <section className="set-section">
        <Field label={t("storage.artifacts")}>
          {storage
            ? t("storage.usage", {
                count: storage.artifacts.count,
                bytes: formatBytes(storage.artifacts.bytes),
              })
            : "—"}
        </Field>
        <Field label={t("storage.cache")}>
          {storage
            ? t("storage.usage", {
                count: storage.cache.entries,
                bytes: formatBytes(storage.cache.bytes),
              })
            : "—"}
        </Field>
        <Field label={t("storage.artifactQuota")}>
          {ret?.artifactQuotaBytes !== undefined
            ? formatBytes(ret.artifactQuotaBytes)
            : t("storage.unlimited")}{" "}
          <SourceHint source={config?.sources?.retentionArtifactQuotaBytes} />
        </Field>
        <Field label={t("storage.keepPerProject")}>
          {ret?.keepPerProject ?? t("storage.unlimited")}{" "}
          <SourceHint source={config?.sources?.retentionKeepPerProject} />
        </Field>
        <Field label={t("storage.maxAge")}>
          {ret?.maxAgeDays !== undefined
            ? t("storage.days", { count: ret.maxAgeDays })
            : t("storage.unlimited")}{" "}
          <SourceHint source={config?.sources?.retentionMaxAgeDays} />
        </Field>
        <Field label={t("storage.garbageCollection")}>
          <Yes
            on={config?.retention.gcAvailable === true}
            yes={t("storage.available")}
            no={t("storage.off")}
          />
        </Field>
      </section>

      {isAdmin && (
        <CollapsibleSection
          title={t("storage.retentionPolicy")}
          subtitle={t("storage.retentionHelp")}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void saveRetention();
            }}
          >
            <div className="token-form">
              <input
                aria-label={t("storage.quotaLabel")}
                type="number"
                min="0"
                value={quotaMb}
                onChange={(e) => setQuotaMb(e.target.value)}
                placeholder={t("storage.unlimitedPlaceholder")}
              />
              <span className="meta">{t("storage.quotaUnit")}</span>
            </div>
            <div className="token-form">
              <input
                aria-label={t("storage.keepPerProject")}
                type="number"
                min="0"
                value={keep}
                onChange={(e) => setKeep(e.target.value)}
                placeholder={t("storage.unlimitedPlaceholder")}
              />
              <span className="meta">{t("storage.keepUnit")}</span>
            </div>
            <div className="token-form">
              <input
                aria-label={t("storage.maxAgeLabel")}
                type="number"
                min="0"
                value={maxAgeDays}
                onChange={(e) => setMaxAgeDays(e.target.value)}
                placeholder={t("storage.unlimitedPlaceholder")}
              />
              <span className="meta">{t("storage.maxAgeUnit")}</span>
            </div>
            <button
              type="submit"
              className="set-primary"
              disabled={updateConfig.isPending}
            >
              {updateConfig.isPending
                ? t("common:actions.saving")
                : t("storage.saveRetention")}
            </button>
          </form>
        </CollapsibleSection>
      )}

      {isAdmin && (
        <CollapsibleSection
          title={t("storage.garbageCollection")}
          subtitle={t("storage.gcHelp")}
        >
          <button
            type="button"
            onClick={() =>
              void (async () => {
                if (
                  !(await confirm({
                    title: t("storage.gcTitle"),
                    body: t("storage.gcBody"),
                    danger: true,
                    confirmLabel: t("storage.runGc"),
                  }))
                )
                  return;
                gc.mutate();
              })()
            }
            disabled={gc.isPending || config?.retention.gcAvailable !== true}
          >
            {gc.isPending ? t("storage.runningGc") : t("storage.runGc")}
          </button>
        </CollapsibleSection>
      )}
    </SettingsSubPage>
  );
}
