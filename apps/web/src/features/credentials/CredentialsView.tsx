/**
 * Shared credentials list/create/rotate/detail view. The instance,
 * project- and workspace-scoped pages are the same screen — only the query, the
 * create-form scope, the sub-line, and the delete-confirm copy differ. Those are
 * props; everything else (filter, list card, rotate/detail modals) lives here.
 */
import { useMemo, useState, type ReactNode } from "react";
import { KeyRound, Plus, RotateCw, Trash2, Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CredentialDto } from "@flowwright/api-contract";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { Select } from "../../shared/ui/Select";
import { Modal } from "../../shared/ui/Modal";
import { Button } from "../../shared/ui/Button";
import { PageHeader } from "../../shared/ui/PageHeader";
import { FilterBar } from "../../shared/ui/FilterBar";
import { DataList } from "../../shared/ui/DataList";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { formatDateTime, formatRelativeTime } from "../../i18n/format";
import { RotateCredentialDialog } from "./RotateCredentialDialog";
import { CredentialDetail } from "./CredentialDetail";

export interface CredentialsViewProps {
  credsQuery: {
    data: CredentialDto[] | undefined;
    isLoading: boolean;
    error: unknown;
  };
  /** i18n key (in the `credentials` ns) for the page subtitle. */
  subtitleKey: string;
  /** i18n keys for the delete-confirm dialog. */
  deleteTitleKey: string;
  deleteBodyKey: string;
  /** Leading portion of the `.cred-sub` line (scope differs per page). */
  renderScope: (c: CredentialDto) => ReactNode;
  /** Resolve a project id to a name for the detail modal. */
  detailProjectName: (id: string) => string | undefined;
  /** Delete a credential by id. */
  onDelete: (id: string) => void;
  /** Render the scoped create form; call `close` on success/cancel. */
  renderCreateForm: (close: () => void) => ReactNode;
  /** Write actions (create/rotate/delete) are shown only when true. */
  canWrite?: boolean;
  /** Extra work when the rotate dialog closes (e.g. refresh a scoped list). */
  onRotateClose?: () => void;
}

export function CredentialsView({
  credsQuery,
  subtitleKey,
  deleteTitleKey,
  deleteBodyKey,
  renderScope,
  detailProjectName,
  onDelete,
  renderCreateForm,
  canWrite = true,
  onRotateClose,
}: CredentialsViewProps): JSX.Element {
  const { t } = useTranslation(["credentials", "common"]);
  const creds = useMemo(
    () =>
      [...(credsQuery.data ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [credsQuery.data]
  );

  const [typeFilter, setTypeFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const [rotating, setRotating] = useState<CredentialDto | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);

  const confirm = useConfirm();

  const typeLabel = (type: string): string =>
    t(`types.${type}` as never, { defaultValue: type });

  async function remove(c: CredentialDto): Promise<void> {
    const ok = await confirm({
      title: t(deleteTitleKey as never),
      body: t(deleteBodyKey as never, { name: c.name }),
      confirmLabel: t("common:actions.delete"),
      danger: true,
    });
    if (ok) onDelete(c.id);
  }

  function closeRotate(): void {
    setRotating(null);
    onRotateClose?.();
  }

  const shown =
    typeFilter === "" ? creds : creds.filter((c) => c.type === typeFilter);
  const typeOpts = [
    { value: "", label: t("allTypes") },
    ...[...new Set(creds.map((c) => c.type))]
      .sort()
      .map((type) => ({ value: type, label: typeLabel(type) })),
  ];

  const state = resolveState({
    isLoading: credsQuery.isLoading,
    error: credsQuery.error,
    isEmpty: creds.length === 0,
    messages: {
      loading: t("loading"),
      unauthorized: t("unauthorized"),
      forbidden: t("forbidden"),
      error: t("loadError"),
      empty: t("empty"),
    },
  });

  const newButton = (
    <Button
      variant="primary"
      aria-expanded={creating}
      onClick={() => setCreating(true)}
    >
      <Plus className="icon" aria-hidden="true" /> {t("new")}
    </Button>
  );

  return (
    <div className="creds">
      <PageHeader
        title={t("title")}
        subtitle={t(subtitleKey as never)}
        actions={canWrite ? newButton : undefined}
      />

      {state.kind !== "ready" ? (
        <StateView
          state={state}
          inline
          title={t("emptyTitle")}
          actions={
            canWrite ? (
              <Button variant="primary" onClick={() => setCreating(true)}>
                <Plus className="icon" aria-hidden="true" /> {t("add")}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          {creds.length > 0 && (
            <FilterBar>
              <div className="creds-filter">
                <Select
                  ariaLabel={t("filterType")}
                  placeholder={t("allTypes")}
                  options={typeOpts}
                  value={typeFilter}
                  onChange={setTypeFilter}
                />
              </div>
            </FilterBar>
          )}
          <DataList
            className="cred-list"
            ariaLabel={t("title")}
            items={shown}
            itemKey={(c) => c.id}
            state={
              shown.length === 0
                ? resolveState({
                    isLoading: false,
                    error: null,
                    isEmpty: true,
                    isFiltered: true,
                    messages: { noMatch: t("noType") },
                  })
                : undefined
            }
            renderItem={(c) => (
              <div className="cred-item">
                <KeyRound className="cred-key" aria-hidden="true" />
                <div className="cred-main">
                  <div className="cred-name-row">
                    <button
                      className="cred-name"
                      onClick={() => setDetailId(c.id)}
                    >
                      {c.name}
                    </button>
                    <span className="cred-badge">{typeLabel(c.type)}</span>
                  </div>
                  <div className="cred-sub">
                    {renderScope(c)}
                    {c.allowedWorkerLabels &&
                      c.allowedWorkerLabels.length > 0 && (
                        <>
                          {" "}
                          ·{" "}
                          {t("workers", {
                            labels: c.allowedWorkerLabels.join(", "),
                          })}
                        </>
                      )}
                    {" · "}
                    {c.lastUsedAt !== null
                      ? t("lastUsed", {
                          time: formatRelativeTime(c.lastUsedAt),
                        })
                      : t("neverUsed")}
                    {" · "}
                    {t("updated", { time: formatDateTime(c.updatedAt) })}
                  </div>
                </div>
                <div className="cred-acts">
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    title={t("details")}
                    aria-label={t("detailsFor", { name: c.name })}
                    onClick={() => setDetailId(c.id)}
                  >
                    <Info className="icon" aria-hidden="true" />
                  </Button>
                  {canWrite && (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        title={t("rotate")}
                        aria-label={t("rotateName", { name: c.name })}
                        onClick={() => setRotating(c)}
                      >
                        <RotateCw className="icon" aria-hidden="true" />
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        iconOnly
                        title={t("common:actions.delete")}
                        aria-label={t("deleteName", { name: c.name })}
                        onClick={() => void remove(c)}
                      >
                        <Trash2 className="icon" aria-hidden="true" />
                      </Button>
                    </>
                  )}
                </div>
              </div>
            )}
          />
        </>
      )}

      {creating && (
        <Modal
          labelledBy="cred-create-title"
          onClose={() => setCreating(false)}
        >
          {renderCreateForm(() => setCreating(false))}
        </Modal>
      )}

      {rotating && (
        <Modal labelledBy="cred-rotate-title" onClose={closeRotate}>
          <RotateCredentialDialog credential={rotating} onClose={closeRotate} />
        </Modal>
      )}

      {detailId && (
        <Modal labelledBy="cred-detail-title" onClose={() => setDetailId(null)}>
          <CredentialDetail
            id={detailId}
            projectName={detailProjectName}
            onClose={() => setDetailId(null)}
          />
        </Modal>
      )}
    </div>
  );
}
