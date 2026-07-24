/**
 * Admin user management UI. Rendered only for callers with `users:admin`. Lists
 * users, creates them (the token is shown **once**),
 * changes roles, rotates tokens, and deletes — the server enforces the safety
 * rules (keep one admin, no self-delete), which surface as action errors.
 *
 * The two lists use the shared `DataTable` (with `rowActions`) so they share the
 * app's table shell and mobile card mode instead of a bespoke `.runs` table.
 */
import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { Role, UserDto, UserTokenDto, WorkspaceRole } from "@flowwright/api-contract";
import {
  useAdminResetMfaMutation,
  useCreateServiceAccountMutation,
  useCreateUserMutation,
  useDeleteUserMutation,
  useMeQuery,
  useRotateUserTokenMutation,
  useSetUserRoleMutation,
  useUsersQuery,
  useWorkspacesQuery,
} from "../../shared/lib/query";
import { useStepUp } from "../../shared/ui/StepUpDialog";
import { resolveState, StateView } from "../../shared/ui/StateView";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Select } from "../../shared/ui/Select";
import { Button } from "../../shared/ui/Button";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { TokenOnce as TokenOnceCard } from "../../shared/ui/TokenOnce";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../i18n/format";
import { initials } from "../../shared/lib/identity";

function TokenOnce({
  created,
  onDismiss,
}: {
  created: UserTokenDto;
  onDismiss: () => void;
}): JSX.Element {
  const { t } = useTranslation("settings");
  return (
    <TokenOnceCard
      intro={t("users.tokenIntro", { name: created.name })}
      secrets={[
        ...(created.temporaryPassword !== undefined
          ? [
              {
                label: t("users.temporaryPassword"),
                value: created.temporaryPassword,
              },
            ]
          : []),
        { label: t("users.apiToken"), value: created.token },
      ]}
      copyValue={created.temporaryPassword ?? created.token}
      onDismiss={onDismiss}
    />
  );
}

export function AdminUsers(): JSX.Element {
  const { t } = useTranslation(["settings", "common"]);
  const usersQuery = useUsersQuery(true);
  const users = usersQuery.data ?? [];
  const selfId = useMeQuery().data?.id;
  const createUser = useCreateUserMutation();
  const createServiceAccount = useCreateServiceAccountMutation();
  const setUserRole = useSetUserRoleMutation();
  const deleteUser = useDeleteUserMutation();
  const rotateToken = useRotateUserTokenMutation();
  const resetMfa = useAdminResetMfaMutation();
  const confirm = useConfirm();
  const { runWithStepUp } = useStepUp();

  const [name, setName] = useState("");
  const [newRole, setNewRole] = useState<Role>("member");
  const [saName, setSaName] = useState("");
  const [saRole, setSaRole] = useState<Role>("member");
  // "" = global service account; otherwise the workspace id it is confined to.
  const [saScope, setSaScope] = useState("");
  const [saWsRole, setSaWsRole] = useState<WorkspaceRole>("workspace_member");
  const [shown, setShown] = useState<UserTokenDto | null>(null);
  const workspaces = useWorkspacesQuery().data ?? [];
  const wsName = (id: string): string => workspaces.find((w) => w.id === id)?.name ?? id;
  const roleOptions = [
    { value: "admin", label: t("users.roles.admin"), color: "var(--ok)" },
    { value: "member", label: t("users.roles.member") },
    { value: "viewer", label: t("users.roles.viewer"), color: "var(--dim)" },
  ];
  const scopeOptions = [
    { value: "", label: t("users.scopeGlobal") },
    ...workspaces.map((w) => ({ value: w.id, label: w.name })),
  ];
  const wsRoleOptions = [
    { value: "workspace_admin", label: t("users.wsRoles.admin"), color: "var(--ok)" },
    { value: "workspace_member", label: t("users.wsRoles.member") },
    { value: "workspace_viewer", label: t("users.wsRoles.viewer"), color: "var(--dim)" },
  ];

  const humans = users.filter((u) => u.kind !== "service");
  const services = users.filter((u) => u.kind === "service");

  async function onCreateUser(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (name.trim() === "") return;
    setShown(
      await createUser.mutateAsync({ name: name.trim(), role: newRole })
    );
    setName("");
  }

  async function onCreateService(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (saName.trim() === "") return;
    setShown(
      await createServiceAccount.mutateAsync(
        saScope === ""
          ? { name: saName.trim(), role: saRole }
          : { name: saName.trim(), workspaceScope: saScope, workspaceRole: saWsRole }
      )
    );
    setSaName("");
  }

  const state = resolveState({
    isLoading: usersQuery.isLoading,
    error: usersQuery.error,
    messages: {
      loading: t("users.loading"),
      error: t("users.loadError"),
      forbidden: t("users.forbidden"),
    },
  });

  async function changeRole(u: UserDto, role: Role): Promise<void> {
    if (role === u.role) return;
    if (
      await confirm({
        title: t("users.changeRoleTitle"),
        body: t("users.changeRoleBody", {
          name: u.name,
          oldRole: u.role,
          newRole: role,
        }),
        confirmLabel: t("users.changeRole"),
      })
    ) {
      setUserRole.mutate({ id: u.id, role });
    }
  }

  const rowActions = (u: UserDto): JSX.Element => {
    const isSelf = u.id === selfId;
    return (
      <>
        <Button
          variant="ghost"
          size="sm"
          onClick={async () => {
            if (
              await confirm({
                title: t("users.rotateTitle"),
                body: t("users.rotateBody", { name: u.name }),
                confirmLabel: t("users.rotateToken"),
                danger: true,
              })
            ) {
              void rotateToken.mutateAsync(u.id).then(setShown);
            }
          }}
        >
          {t("users.rotateApiToken")}
        </Button>
        {u.mfaEnabled && !isSelf && (
          <Button
            variant="ghost"
            size="sm"
            onClick={async () => {
              if (
                await confirm({
                  title: t("users.resetMfaTitle"),
                  body: t("users.resetMfaBody", { name: u.name }),
                  confirmLabel: t("users.resetMfa"),
                  danger: true,
                })
              ) {
                void runWithStepUp(() => resetMfa.mutateAsync({ id: u.id, reason: "Administrator reset via console" })).catch(() => {});
              }
            }}
          >
            {t("users.resetMfa")}
          </Button>
        )}
        <Button
          variant={isSelf ? "ghost" : "danger"}
          size="sm"
          disabled={isSelf}
          title={isSelf ? t("users.cannotDeleteSelf") : undefined}
          onClick={async () => {
            if (
              await confirm({
                title: t("users.deleteTitle"),
                body: t("users.deleteBody", { name: u.name }),
                confirmLabel: t("common:actions.delete"),
                danger: true,
              })
            ) {
              deleteUser.mutate(u.id);
            }
          }}
        >
          {t("common:actions.delete")}
        </Button>
      </>
    );
  };

  /** Column set for a user list; `thirdHeader`/`thirdCell` differ (Password vs Auth).
   * `includeMfa` adds a two-factor status column (humans only — service accounts
   * are token-only and never enroll). */
  const columns = (
    firstHeader: string,
    thirdHeader: string,
    thirdCell: (u: UserDto) => React.ReactNode,
    includeMfa = false
  ): Column<UserDto>[] => [
    {
      key: "user",
      header: firstHeader,
      primary: true,
      cell: (u) => (
        <div className="user-cell">
          <span className="user-avatar" aria-hidden="true">
            {initials(u.name)}
          </span>
          <div>
            <div className="proj-name">
              {u.name}
              {u.id === selfId && (
                <span className="badge you-badge">{t("users.you")}</span>
              )}
            </div>
            <div className="run-id">{u.id}</div>
          </div>
        </div>
      ),
    },
    {
      key: "role",
      header: t("users.role"),
      cell: (u) => (
        // A workspace-scoped account's coarse role is inert (its permissions come
        // from its workspace membership) — show it fixed, edited on the workspace.
        u.workspaceScope != null ? (
          <span className="dt-muted">{t("users.scopedRole")}</span>
        ) : (
          <Select
            ariaLabel={t("users.roleFor", { name: u.name })}
            options={roleOptions}
            value={u.role}
            disabled={u.id === selfId}
            onChange={(role) => void changeRole(u, role as Role)}
          />
        )
      ),
    },
    {
      key: "third",
      header: thirdHeader,
      hideBelow: "tablet",
      cell: (u) => <span className="dt-muted">{thirdCell(u)}</span>,
    },
    ...(includeMfa
      ? [{
          key: "mfa",
          header: t("users.mfa"),
          hideBelow: "tablet" as const,
          cell: (u: UserDto) =>
            u.mfaEnabled ? (
              <span className="badge mfa-on"><ShieldCheck className="icon-inline" aria-hidden="true" /> {t("users.mfaOn")}</span>
            ) : (
              <span className="dt-muted">{u.mfaRequired ? t("users.mfaRequired") : t("users.mfaOff")}</span>
            ),
        }]
      : []),
    {
      key: "created",
      header: t("users.created"),
      hideBelow: "tablet",
      cell: (u) => (
        <span className="dt-muted">{formatDateTime(u.createdAt)}</span>
      ),
    },
  ];

  if (state.kind !== "ready") {
    return (
      <section className="set-section set-users">
        <h3>{t("users.title")}</h3>
        <StateView state={state} inline title={t("users.emptyTitle")} />
      </section>
    );
  }

  return (
    <>
      {shown && <TokenOnce created={shown} onDismiss={() => setShown(null)} />}

      <section className="set-section set-users">
        <h3>{t("users.title")}</h3>
        <div className="meta">{t("users.peopleHelp")}</div>
        <form className="user-create" onSubmit={(e) => void onCreateUser(e)}>
          <input
            aria-label={t("users.newUserName")}
            placeholder={t("users.newUserPlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="user-create-role">
            <Select
              ariaLabel={t("users.newUserRole")}
              options={roleOptions}
              value={newRole}
              onChange={(r) => setNewRole(r as Role)}
            />
          </div>
          <Button
            variant="primary"
            size="sm"
            type="submit"
            disabled={name.trim() === ""}
          >
            {t("users.addUser")}
          </Button>
        </form>
        {humans.length === 0 ? (
          <div className="proj-sub">{t("users.noUsers")}</div>
        ) : (
          <DataTable
            columns={columns(t("users.user"), t("users.password"), (u) =>
              u.hasPassword
                ? u.forcePasswordChange
                  ? t("users.temporary")
                  : t("users.set")
                : t("users.none"),
              true
            )}
            rows={humans}
            rowKey={(u) => u.id}
            rowActions={rowActions}
            ariaLabel={t("users.title")}
          />
        )}
      </section>

      <section className="set-section set-users">
        <h3>{t("users.serviceAccounts")}</h3>
        <div className="meta">{t("users.serviceHelp")}</div>
        <form className="user-create" onSubmit={(e) => void onCreateService(e)}>
          <input
            aria-label={t("users.newServiceName")}
            placeholder={t("users.newServicePlaceholder")}
            value={saName}
            onChange={(e) => setSaName(e.target.value)}
          />
          <div className="user-create-role">
            <Select
              ariaLabel={t("users.newServiceScope")}
              options={scopeOptions}
              value={saScope}
              onChange={setSaScope}
            />
          </div>
          <div className="user-create-role">
            {saScope === "" ? (
              <Select
                ariaLabel={t("users.newServiceRole")}
                options={roleOptions}
                value={saRole}
                onChange={(r) => setSaRole(r as Role)}
              />
            ) : (
              <Select
                ariaLabel={t("users.newServiceWsRole")}
                options={wsRoleOptions}
                value={saWsRole}
                onChange={(r) => setSaWsRole(r as WorkspaceRole)}
              />
            )}
          </div>
          <Button
            variant="primary"
            size="sm"
            type="submit"
            disabled={saName.trim() === ""}
          >
            {t("users.addService")}
          </Button>
        </form>
        {services.length === 0 ? (
          <div className="proj-sub">{t("users.noServices")}</div>
        ) : (
          <DataTable
            columns={columns(t("users.serviceAccount"), t("users.scope"), (u) =>
              u.workspaceScope != null ? wsName(u.workspaceScope) : t("users.scopeGlobal")
            )}
            rows={services}
            rowKey={(u) => u.id}
            rowActions={rowActions}
            ariaLabel={t("users.serviceAccounts")}
          />
        )}
      </section>
    </>
  );
}
