import { useState } from "react";
import type { CreateProjectRequest } from "@flowwright/api-contract";
import { ApiRequestError } from "../../shared/lib/api";
import { Button } from "../../shared/ui/Button";
import { useTranslation } from "react-i18next";

interface FormState { name: string; repo: string; branch: string; file: string; setup: string; schedule: string; requiredLabels: string; requiredCapabilities: string; preferredLabels: string; priority: string; maxConcurrency: string }

/** Create/edit a project. The same field set drives POST and PATCH. */
export function ProjectForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
  footerNote,
  modal = false,
}: {
  initial?: Partial<Record<keyof FormState, string | null>>;
  submitLabel: string;
  onSubmit: (body: CreateProjectRequest) => Promise<void>;
  onCancel?: () => void;
  /** Quiet context shown at the far right of the action row (e.g. "Will live in …"). */
  footerNote?: React.ReactNode;
  /** When hosted inside the edit modal: scrolls its body, sticky footer. Otherwise
   * renders flush so the hosting page supplies the card chrome. */
  modal?: boolean;
}): JSX.Element {
  const { t } = useTranslation(["projects", "common"]);
  const [f, setF] = useState<FormState>({
    name: initial?.name ?? "",
    repo: initial?.repo ?? "",
    branch: initial?.branch ?? "",
    file: initial?.file ?? "",
    setup: initial?.setup ?? "",
    schedule: initial?.schedule ?? "",
    requiredLabels: initial?.requiredLabels ?? "",
    requiredCapabilities: initial?.requiredCapabilities ?? "",
    preferredLabels: initial?.preferredLabels ?? "",
    priority: initial?.priority ?? "",
    maxConcurrency: initial?.maxConcurrency ?? "",
  });
  const [err, setErr] = useState("");
  const set = (k: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setErr("");
    const body: CreateProjectRequest = { name: f.name.trim(), repo: f.repo.trim() };
    if (f.branch.trim()) body.branch = f.branch.trim();
    if (f.file.trim()) body.file = f.file.trim();
    if (f.setup.trim()) body.setup = f.setup.trim();
    if (f.schedule.trim()) body.schedule = f.schedule.trim();
    // Required worker labels: comma-separated → string[]. Always send the
    // `worker` object so clearing the field removes the requirement on edit.
    const requiredLabels = f.requiredLabels.split(",").map((l) => l.trim()).filter((l) => l !== "");
    const requiredCapabilities = f.requiredCapabilities.split(",").map((l) => l.trim()).filter((l) => l !== "");
    // Soft-affinity preferred labels: preferred, never required.
    const preferredLabels = f.preferredLabels.split(",").map((l) => l.trim()).filter((l) => l !== "");
    body.worker = { requiredLabels, requiredCapabilities, preferredLabels };
    if (!body.name || !body.repo) {
      setErr(t("form.nameRepoRequired"));
      return;
    }
    // Scheduling. Empty → omit so the server applies its default
    // (priority 0 / unlimited concurrency) — which also clears them on edit.
    if (f.priority.trim()) {
      const p = Number(f.priority.trim());
      if (!Number.isInteger(p)) { setErr(t("form.priorityWhole")); return; }
      body.priority = p;
    }
    if (f.maxConcurrency.trim()) {
      const m = Number(f.maxConcurrency.trim());
      if (!Number.isInteger(m) || m < 1) { setErr(t("form.concurrencyPositive")); return; }
      body.maxConcurrency = m;
    }
    try {
      await onSubmit(body);
    } catch (e2) {
      setErr(e2 instanceof ApiRequestError ? e2.message : t("form.failed"));
    }
  }

  return (
    <form className={`pd-form ${modal ? "pd-form--modal" : "pd-form--page"}`} onSubmit={submit} aria-label={t("form.configuration")}>
      <div className="pd-card-body">
        <div className="pd-sec-label">{t("form.source")}</div>
        <div className="pd-field">
          <label htmlFor="pf-name">{t("form.name")}</label>
          <input id="pf-name" placeholder={t("form.namePlaceholder")} value={f.name} onChange={set("name")} />
        </div>
        <div className="pd-field">
          <label htmlFor="pf-repo">{t("form.repository")}</label>
          <input id="pf-repo" placeholder={t("form.repositoryPlaceholder")} value={f.repo} onChange={set("repo")} />
        </div>
        <div className="pd-form-grid">
          <div className="pd-field">
            <label htmlFor="pf-branch">{t("form.branch")} <span className="opt">{t("form.optional")}</span></label>
            <input id="pf-branch" placeholder={t("form.branchPlaceholder")} value={f.branch} onChange={set("branch")} />
          </div>
          <div className="pd-field">
            <label htmlFor="pf-file">{t("form.pipelineFile")}</label>
            <input id="pf-file" placeholder={t("form.pipelinePlaceholder")} value={f.file} onChange={set("file")} />
          </div>
        </div>
        <div className="pd-field">
          <label htmlFor="pf-setup">{t("form.setup")} <span className="opt">{t("form.optional")}</span></label>
          <input id="pf-setup" placeholder={t("form.setupPlaceholder")} value={f.setup} onChange={set("setup")} />
        </div>

        <div className="pd-sec-label">{t("form.schedulePriority")}</div>
        <div className="pd-field">
          <label htmlFor="pf-schedule">{t("form.schedule")} <span className="opt">{t("form.optional")}</span></label>
          <input id="pf-schedule" placeholder={t("form.schedulePlaceholder")} value={f.schedule} onChange={set("schedule")} />
        </div>
        <div className="pd-form-grid">
          <div className="pd-field">
            <label htmlFor="pf-prio">{t("form.priority")} <span className="opt">{t("form.optional")}</span></label>
            <input id="pf-prio" placeholder="0" value={f.priority} onChange={set("priority")} />
          </div>
          <div className="pd-field">
            <label htmlFor="pf-maxc">{t("form.maxConcurrent")} <span className="opt">{t("form.optional")}</span></label>
            <input id="pf-maxc" placeholder={t("form.unlimited")} value={f.maxConcurrency} onChange={set("maxConcurrency")} />
          </div>
        </div>

        <div className="pd-sec-label">{t("form.workerRequirements")}</div>
        <div className="pd-form-grid">
          <div className="pd-field">
            <label htmlFor="pf-req-labels">{t("form.requiredLabels")} <span className="opt">{t("form.optional")}</span></label>
            <input id="pf-req-labels" placeholder={t("form.labelsPlaceholder")} value={f.requiredLabels} onChange={set("requiredLabels")} />
          </div>
          <div className="pd-field">
            <label htmlFor="pf-req-caps">{t("form.requiredCapabilities")} <span className="opt">{t("form.optional")}</span></label>
            <input id="pf-req-caps" placeholder={t("form.capabilitiesPlaceholder")} value={f.requiredCapabilities} onChange={set("requiredCapabilities")} />
          </div>
        </div>
        <div className="pd-field">
          <label htmlFor="pf-pref">{t("form.preferredLabels")} <span className="opt">{t("form.softOptional")}</span></label>
          <input id="pf-pref" placeholder={t("form.preferredPlaceholder")} value={f.preferredLabels} onChange={set("preferredLabels")} />
        </div>

        <div className="pd-form-actions">
          <Button variant="primary" type="submit">{submitLabel}</Button>
          {onCancel && <Button variant="secondary" onClick={onCancel}>{t("actions.cancel", { ns: "common" })}</Button>}
          {err && <span className="pd-form-err" role="alert">{err}</span>}
          {footerNote && <span className="pd-form-note">{footerNote}</span>}
        </div>
      </div>
    </form>
  );
}
