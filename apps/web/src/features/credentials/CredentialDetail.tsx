/**
 * Credential detail: answers "who changed it, which runs used it, which
 * projects depend on it" — all from the audit trail, never the value.
 */
import type { ReactNode } from "react";
import { KeyRound, X } from "lucide-react";
import { useCredentialQuery } from "../../shared/lib/query";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { Button } from "../../shared/ui/Button";
import { fmtTime, fmtAgo } from "../../shared/lib/util";
import { useTranslation } from "react-i18next";

export function CredentialDetail({ id, projectName, onClose }: { id: string; projectName: (id: string) => string | undefined; onClose: () => void }): JSX.Element {
  const { t } = useTranslation(["credentials", "common"]);
  const typeLabel = (type: string): string => t(`types.${type}` as never, { defaultValue: type });
  const query = useCredentialQuery(id);
  const state = resolveState({
    isLoading: query.isLoading,
    error: query.error,
    messages: { loading: t("detail.loading"), forbidden: t("detail.forbidden"), error: t("detail.loadError") },
  });

  const head = (title: ReactNode): JSX.Element => (
    <div className="fmodal-head">
      <span className="fmodal-glyph" aria-hidden="true">
        <KeyRound className="icon" />
      </span>
      <h3 className="fmodal-title" id="cred-detail-title">
        {title}
      </h3>
      <button
        type="button"
        className="fmodal-x"
        onClick={onClose}
        aria-label={t("common:actions.close")}
      >
        <X className="icon" aria-hidden="true" />
      </button>
    </div>
  );

  if (state.kind !== "ready" || !query.data) {
    return (
      <div className="fmodal cred-detail">
        {head(t("credential"))}
        <div className="fmodal-body">
          <StateView state={state} inline />
        </div>
        <div className="fmodal-foot">
          <Button variant="secondary" onClick={onClose}>{t("actions.close", { ns: "common" })}</Button>
        </div>
      </div>
    );
  }

  const { credential: c, dependents, audit } = query.data;
  return (
    <div className="fmodal cred-detail">
      {head(<>{c.name} <span className="badge">{typeLabel(c.type)}</span></>)}
      <div className="fmodal-body">
        <div className="meta">
          {c.scopeKind === "project" ? t("scope.project", { name: projectName(c.scopeRef ?? "") ?? c.scopeRef }) : c.scopeKind === "workspace" ? t("scope.workspace", { name: c.scopeRef }) : t("scope.instance")} · {c.provider}
          {" · "}{t("created", { time: fmtTime(c.createdAt) })}{" · "}{c.lastUsedAt !== null ? t("lastUsed", { time: fmtAgo(c.lastUsedAt) }) : t("neverUsed")}
          {c.allowedWorkerLabels && c.allowedWorkerLabels.length > 0 && <>{" · "}{t("workers", { labels: c.allowedWorkerLabels.join(", ") })}</>}
        </div>

        <h4 className="cred-detail-h">{t("detail.dependents")}</h4>
        {dependents.length === 0 ? (
          <p className="proj-sub">{t("detail.noDependents")}</p>
        ) : (
          <ul className="cred-dep-list">
            {dependents.map((d) => (
              <li key={d.projectId}>
                <span className="cred-name">{d.projectName ?? d.projectId}</span>
                <span className="proj-sub"> · {t("detail.stages", { stages: d.stages.join(", ") || "—" })} · {t("lastUsed", { time: fmtAgo(d.lastUsedAt) })}</span>
              </li>
            ))}
          </ul>
        )}

        <h4 className="cred-detail-h">{t("detail.recentActivity")}</h4>
        {audit.length === 0 ? (
          <p className="proj-sub">{t("detail.noActivity")}</p>
        ) : (
          <ul className="cred-audit-list">
            {[...audit].slice(-12).reverse().map((e) => (
              <li key={e.seq}>
                <code>{e.action}</code>
                <span className="proj-sub"> · {e.actor} · {fmtTime(e.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="fmodal-foot">
        <Button variant="secondary" onClick={onClose}>{t("actions.close", { ns: "common" })}</Button>
      </div>
    </div>
  );
}
