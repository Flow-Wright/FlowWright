/**
 * Admin worker-identity management UI. Rendered only for callers with
 * `worker:identity`. Lists server-owned worker identities, creates them (the
 * enrollment token is shown **once**), edits their trusted labels, revokes /
 * restores them, rotates their token, and deletes them. The server enforces the
 * safety rules, which surface as action errors.
 */
import { useState } from "react";
import type {
  WorkerIdentityDto,
  WorkerIdentityTokenDto,
} from "@flowwright/api-contract";
import {
  useCreateWorkerIdentityMutation,
  useDeleteWorkerIdentityMutation,
  useRotateWorkerIdentityTokenMutation,
  useUpdateWorkerIdentityMutation,
  useWorkerIdentitiesQuery,
} from "../../shared/lib/query";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Button } from "../../shared/ui/Button";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { TokenOnce as TokenOnceCard } from "../../shared/ui/TokenOnce";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../i18n/format";

/** Parse a comma-separated labels input into a deduplicated, trimmed string[]. */
function parseLabels(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

function TokenOnce({
  created,
  onDismiss,
}: {
  created: WorkerIdentityTokenDto;
  onDismiss: () => void;
}): JSX.Element {
  const { t } = useTranslation("settings");
  return (
    <TokenOnceCard
      intro={t("workerIdentities.tokenIntro", { name: created.name })}
      secrets={[
        { label: t("workerIdentities.enrollmentToken"), value: created.token },
      ]}
      copyValue={created.token}
      onDismiss={onDismiss}
    />
  );
}

/** Per-row controls (own mutation hooks + the trusted-labels editor). Rendered in
 * the DataTable's actions column. */
function IdentityActions({
  id,
  onShown,
}: {
  id: WorkerIdentityDto;
  onShown: (t: WorkerIdentityTokenDto) => void;
}): JSX.Element {
  const { t } = useTranslation(["settings", "common"]);
  const update = useUpdateWorkerIdentityMutation();
  const deleteIdentity = useDeleteWorkerIdentityMutation();
  const rotateToken = useRotateWorkerIdentityTokenMutation();
  const confirm = useConfirm();
  const [labels, setLabels] = useState(id.trustedLabels.join(", "));

  return (
    <div className="wid-actions">
      <div className="token-form">
        <input
          aria-label={t("workerIdentities.trustedLabelsFor", { name: id.name })}
          placeholder={t("workerIdentities.labelsPlaceholder")}
          value={labels}
          onChange={(e) => setLabels(e.target.value)}
        />
        <Button
          variant="secondary"
          size="sm"
          onClick={async () => {
            if (
              await confirm({
                title: t("workerIdentities.saveLabelsTitle"),
                body: t("workerIdentities.saveLabelsBody", {
                  name: id.name,
                  labels:
                    parseLabels(labels).join(", ") ||
                    t("workerIdentities.none"),
                }),
                confirmLabel: t("common:actions.save"),
              })
            ) {
              update.mutate({
                name: id.name,
                body: { trustedLabels: parseLabels(labels) },
              });
            }
          }}
        >
          {t("workerIdentities.saveLabels")}
        </Button>
      </div>
      <div className="wid-action-row">
        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            update.mutate({ name: id.name, body: { revoked: !id.revoked } })
          }
        >
          {id.revoked
            ? t("workerIdentities.restore")
            : t("workerIdentities.revoke")}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={async () => {
            if (
              await confirm({
                title: t("workerIdentities.rotateTitle"),
                body: t("workerIdentities.rotateBody", { name: id.name }),
                confirmLabel: t("workerIdentities.rotateToken"),
                danger: true,
              })
            ) {
              void rotateToken.mutateAsync(id.name).then(onShown);
            }
          }}
        >
          {t("workerIdentities.rotateToken")}
        </Button>
        <Button
          variant="danger"
          size="sm"
          onClick={async () => {
            if (
              await confirm({
                title: t("workerIdentities.deleteTitle"),
                body: t("workerIdentities.deleteBody", { name: id.name }),
                confirmLabel: t("common:actions.delete"),
                danger: true,
              })
            ) {
              deleteIdentity.mutate(id.name);
            }
          }}
        >
          {t("common:actions.delete")}
        </Button>
      </div>
    </div>
  );
}

export function AdminWorkerIdentities(): JSX.Element {
  const { t } = useTranslation("settings");
  const identitiesQuery = useWorkerIdentitiesQuery(true);
  const identities = identitiesQuery.data ?? [];
  const createIdentity = useCreateWorkerIdentityMutation();

  const [name, setName] = useState("");
  const [trustedLabels, setTrustedLabels] = useState("");
  const [shown, setShown] = useState<WorkerIdentityTokenDto | null>(null);

  async function onCreate(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (name.trim() === "") return;
    setShown(
      await createIdentity.mutateAsync({
        name: name.trim(),
        trustedLabels: parseLabels(trustedLabels),
      })
    );
    setName("");
    setTrustedLabels("");
  }

  const state = resolveState({
    isLoading: identitiesQuery.isLoading,
    error: identitiesQuery.error,
    messages: {
      loading: t("workerIdentities.loading"),
      error: t("workerIdentities.loadError"),
      forbidden: t("workerIdentities.forbidden"),
    },
  });

  const columns: Column<WorkerIdentityDto>[] = [
    {
      key: "name",
      header: t("workerIdentities.name"),
      primary: true,
      cell: (id) => <div className="proj-name">{id.name}</div>,
    },
    {
      key: "labels",
      header: t("workerIdentities.trustedLabels"),
      hideBelow: "tablet",
      cell: (id) => (
        <span className="wk-labels">
          {id.trustedLabels.length ? (
            id.trustedLabels.map((l) => (
              <span key={l} className="badge" style={{ marginRight: 4 }}>
                {l}
              </span>
            ))
          ) : (
            <span className="proj-sub">—</span>
          )}
        </span>
      ),
    },
    {
      key: "status",
      header: t("workerIdentities.status"),
      cell: (id) =>
        id.revoked ? (
          <span className="badge">{t("workerIdentities.revoked")}</span>
        ) : (
          <span className="badge ok">{t("workerIdentities.active")}</span>
        ),
    },
    {
      key: "seen",
      header: t("workerIdentities.lastSeen"),
      hideBelow: "tablet",
      cell: (id) => (
        <span className="proj-sub">
          {id.lastSeenAt !== null ? formatDateTime(id.lastSeenAt) : "—"}
        </span>
      ),
    },
    {
      key: "created",
      header: t("workerIdentities.created"),
      hideBelow: "tablet",
      cell: (id) => (
        <span className="proj-sub">{formatDateTime(id.createdAt)}</span>
      ),
    },
  ];

  if (state.kind !== "ready") {
    return (
      <section className="set-section set-users">
        <h3>{t("workerIdentities.title")}</h3>
        <StateView
          state={state}
          inline
          title={t("workerIdentities.emptyTitle")}
        />
      </section>
    );
  }

  return (
    <>
      {shown && <TokenOnce created={shown} onDismiss={() => setShown(null)} />}

      <section className="set-section set-users">
        <h3>{t("workerIdentities.title")}</h3>
        <div className="meta">{t("workerIdentities.help")}</div>
        <form className="user-create" onSubmit={(e) => void onCreate(e)}>
          <input
            aria-label={t("workerIdentities.newName")}
            placeholder={t("workerIdentities.newNamePlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            aria-label={t("workerIdentities.trustedLabels")}
            placeholder={t("workerIdentities.newLabelsPlaceholder")}
            value={trustedLabels}
            onChange={(e) => setTrustedLabels(e.target.value)}
          />
          <Button
            variant="primary"
            size="sm"
            type="submit"
            disabled={name.trim() === ""}
          >
            {t("workerIdentities.add")}
          </Button>
        </form>
        {identities.length === 0 ? (
          <div className="proj-sub">{t("workerIdentities.emptyTitle")}</div>
        ) : (
          <DataTable
            columns={columns}
            rows={identities}
            rowKey={(id) => id.name}
            rowActions={(id) => <IdentityActions id={id} onShown={setShown} />}
            ariaLabel={t("workerIdentities.title")}
          />
        )}
      </section>
    </>
  );
}
