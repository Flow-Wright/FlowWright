/** Worker fleet: in-process concurrency (editable), drain/remove, and how to add one. */
import { useEffect, useState } from "react";
import {
  useConfigQuery,
  useMeQuery,
  useUpdateConfigMutation,
} from "../../shared/lib/query";
import { can } from "../../shared/lib/permissions";
import { Workers } from "../workers/Workers";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { AdminWorkerIdentities } from "./AdminWorkerIdentities";
import { SettingsSubPage, CollapsibleSection, Field } from "./widgets";
import { useTranslation } from "react-i18next";

// i18n-ignore -- shell command and path are fixed technical syntax.
const WORKER_COMMAND = "FW_DATA_DIR=/path/to/.flowwright flowwright-worker";

export function WorkersSettings(): JSX.Element {
  const { t } = useTranslation(["settings", "common"]);
  const me = useMeQuery().data;
  const config = useConfigQuery().data;
  const updateConfig = useUpdateConfigMutation();
  const confirm = useConfirm();
  const isAdmin = can(me, "settings:admin");

  const canManageWorkerIdentities = can(me, "worker:identity");
  const current = config?.runtime.concurrency;
  const [concurrency, setConcurrency] = useState("");
  useEffect(() => {
    setConcurrency(current !== undefined ? String(current) : "");
  }, [current]);

  async function save(): Promise<void> {
    const n = Number(concurrency);
    if (!(n >= 0) || !Number.isInteger(n)) return;
    const ok = await confirm({
      title: t("workers.saveTitle"),
      body:
        n === 0
          ? t("workers.saveZeroBody")
          : t("workers.saveBody", { count: n }),
      confirmLabel: t("common:actions.save"),
    });
    if (!ok) return;
    updateConfig.mutate({ concurrency: n });
  }

  return (
    <SettingsSubPage
      title={t("workers.title")}
      subtitle={t("workers.subtitle")}
    >
      {config !== undefined && (
        <section className="set-section">
          <Field label={t("workers.mode")}>
            <span className="badge">{config.runtime.workersMode}</span>
          </Field>
          <Field label={t("workers.concurrency")}>
            {config.runtime.concurrency}
          </Field>
          <Field label={t("workers.protocol")}>
            v{config.runtime.workerProtocol}
          </Field>
        </section>
      )}

      {isAdmin && (
        <CollapsibleSection
          title={t("workers.concurrency")}
          subtitle={t("workers.concurrencyHelp")}
        >
          <form
            className="token-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <input
              aria-label={t("workers.concurrencyLabel")}
              type="number"
              min="0"
              value={concurrency}
              onChange={(e) => setConcurrency(e.target.value)}
              placeholder="0"
            />
            <span className="meta">{t("workers.concurrentRuns")}</span>
            <button
              type="submit"
              className="set-primary"
              disabled={updateConfig.isPending}
            >
              {updateConfig.isPending
                ? t("common:actions.saving")
                : t("common:actions.save")}
            </button>
          </form>
        </CollapsibleSection>
      )}

      <div className="workers-index workers-index--embedded">
        <Workers variant="embedded" />
      </div>

      <CollapsibleSection
        title={t("workers.add")}
        subtitle={t("workers.addHelp")}
      >
        <pre className="set-code">{WORKER_COMMAND}</pre>
        <div className="meta">{t("workers.capacityHelp")}</div>
      </CollapsibleSection>

      {/* Worker identities live inside Workers (per the design). The component
          renders its own card + heading. */}
      {canManageWorkerIdentities && <AdminWorkerIdentities />}
    </SettingsSubPage>
  );
}
