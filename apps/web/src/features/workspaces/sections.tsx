/**
 * Reusable workspace administration sections. Each section operates on
 * one workspace and is capability-gated. They are composed both by the routed
 * workspace shell pages (Overview/Members/Credentials/Activity/Settings under
 * `/w/:slug/...`) and by the instance-admin omnibus view at
 * `/admin/workspaces/:id`, so the two surfaces stay behaviourally identical.
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, KeyRound, Plus, Trash2, UserPlus, X } from "lucide-react";
import type { ProjectWithStatusDto, UserDto, UserTokenDto, WorkspaceMemberDto, WorkspaceRole, WorkspaceUsageDto, WorkspaceWithRoleDto } from "@flowwright/api-contract";
import {
  useAddWorkspaceMemberMutation,
  useCreateWorkspaceCredentialMutation,
  useCreateWorkspaceServiceAccountMutation,
  useDeleteWorkspaceCredentialMutation,
  useDeleteWorkspaceServiceAccountMutation,
  useMeQuery,
  useRemoveWorkspaceMemberMutation,
  useRotateWorkspaceServiceAccountTokenMutation,
  useSetWorkspaceMemberRoleMutation,
  useUpdateWorkspaceMutation,
  useWorkspaceAuditQuery,
  useWorkspaceCredentialsQuery,
  useWorkspaceMembersQuery,
  useWorkspaceProjectsQuery,
  useWorkspaceServiceAccountsQuery,
  useWorkspaceUsageQuery,
} from "../../shared/lib/query";
import { TokenOnce } from "../../shared/ui/TokenOnce";
import { AnimatedProgressFill } from "../../shared/ui/AnimatedProgressFill";
import { Dot } from "../../shared/ui/Pill";
import { Modal } from "../../shared/ui/Modal";
import { Button } from "../../shared/ui/Button";
import { Select } from "../../shared/ui/Select";
import { DataTable, type Column } from "../../shared/ui/DataTable";
import { DataList } from "../../shared/ui/DataList";
import { EmptyState } from "../../shared/ui/EmptyState";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { AuditEventRow } from "../audit/audit-shared";
import { fmtAgo, fmtBytes } from "../../shared/lib/util";
import { avatarColor, initials } from "../../shared/lib/identity";
import { roleLabel } from "./WorkspacesPage";
import { useTranslation } from "react-i18next";

const ROLES: WorkspaceRole[] = ["workspace_admin", "workspace_member", "workspace_viewer"];
const FLEX: React.CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" };

export function Section({ title, count, action, flush, children }: { title: string; count?: number; action?: JSX.Element; flush?: boolean; children: React.ReactNode }): JSX.Element {
  return (
    <section className="ws-sec">
      <div className="ws-sec-head">
        <span className="ws-sec-title">{title}</span>
        {count !== undefined && <span className="ws-sec-count">{count}</span>}
        <span className="ws-sec-spacer" />
        {action}
      </div>
      <div className={flush ? "ws-sec-body ws-sec-body--flush" : "ws-sec-body"}>{children}</div>
    </section>
  );
}

/** Workspace KPI cards derived from usage. */
export function UsageKpis({ usage, quotaBytes }: { usage: WorkspaceUsageDto | undefined; quotaBytes: number | null }): JSX.Element | null {
  const { t } = useTranslation("workspaces");
  if (!usage) return null;
  const running = usage.runsByStatus.running ?? 0;
  const failed = usage.runsByStatus.failed ?? 0;
  const success = usage.runsByStatus.success ?? 0;
  const decided = success + failed;
  const rate = decided > 0 ? Math.round((success / decided) * 100) : null;
  const used = usage.artifactBytes;
  const pct = quotaBytes && quotaBytes > 0 ? Math.min(100, Math.round((used / quotaBytes) * 100)) : null;
  return (
    <div className="wsd-kpis">
      <div className="wsd-kpi"><div className="k ok"><span className="dot" aria-hidden="true" />{t("sections.activeRuns")}</div><div className="v">{running}</div><div className="s">{t("sections.runningNow")}</div></div>
      <div className="wsd-kpi"><div className="k bad">{t("sections.failed")}</div><div className="v">{failed}</div><div className="s">{t("sections.window")}</div></div>
      <div className="wsd-kpi"><div className="k">{t("sections.runs")}</div><div className="v">{usage.runsTotal}</div><div className="s">{rate === null ? t("sections.noFinished") : t("sections.successRate", { rate })}</div></div>
      <div className="wsd-kpi">
        <div className="k">{t("sections.storage")}</div>
        <div className="v">{fmtBytes(used)}{quotaBytes ? <span className="wsd-kpi-q"> / {fmtBytes(quotaBytes)}</span> : null}</div>
        {pct !== null ? <div className="wsd-kpi-bar"><AnimatedProgressFill value={pct} className={pct >= 85 ? "warn" : undefined} /></div> : <div className="s">{t("sections.noQuota")}</div>}
      </div>
    </div>
  );
}

export function ProjectsSection({ workspace, createAction = true }: { workspace: WorkspaceWithRoleDto; createAction?: boolean }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const projects = useWorkspaceProjectsQuery(workspace.id).data?.items ?? [];
  const base = `/w/${encodeURIComponent(workspace.slug)}/projects`;
  const columns: Column<ProjectWithStatusDto>[] = [
    {
      key: "name",
      header: t("sections.project"),
      primary: true,
      cell: (p) => <span className="ws-pt-name"><Dot status={p.lastRun?.status ?? ""} /><span className="ellip">{p.name}</span></span>,
    },
    { key: "repo", header: t("sections.repository"), hideBelow: "tablet", cell: (p) => <code className="ws-pt-repo">{p.repo.replace(/^https?:\/\//, "").replace(/\.git$/, "")}</code> },
    { key: "sched", header: t("sections.schedule"), hideBelow: "tablet", cell: (p) => (p.schedule ? <code className="ws-chip">{p.schedule}</code> : <span className="ws-dash">—</span>) },
  ];
  return (
    <Section title={t("sections.projects")} count={projects.length} flush {...(createAction && workspace.capabilities.createProject ? { action: <Button variant="ghost" size="sm" to={`${base}/new`}><Plus className="icon" aria-hidden="true" /> {t("sections.newProject")}</Button> } : {})}>
      {projects.length === 0 ? (
        <EmptyState size="compact" title={t("sections.noProjects")} description={t("sections.noProjectsDescription")} />
      ) : (
        <DataTable
          columns={columns}
          rows={projects}
          rowKey={(p) => p.id}
          rowHref={(p) => `${base}/${encodeURIComponent(p.slug ?? p.id)}`}
          rowLabel={(p) => p.name}
          ariaLabel={t("sections.workspaceProjects")}
        />
      )}
    </Section>
  );
}

export function UsageSection({ workspaceId }: { workspaceId: string }): JSX.Element | null {
  const { t } = useTranslation("workspaces");
  const usage = useWorkspaceUsageQuery(workspaceId, true).data;
  if (!usage) return null;
  const order = ["running", "queued", "success", "failed"];
  const statuses = Object.entries(usage.runsByStatus).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  return (
    <div className="meta" style={{ ...FLEX, marginTop: 8 }}>
      <span>{usage.runsTotal} {t("sections.runs").toLocaleLowerCase()}</span>
      {statuses.map(([s, n]) => <span key={s} className="badge">{n} {s}</span>)}
      <span>{t("sections.artifacts", { size: fmtBytes(usage.artifactBytes) })}</span>
    </div>
  );
}

/** Parse a settings input: "" → null (clear), valid int ≥1 → the number,
 * invalid → undefined (skip the update). */
function parseSetting(v: string): number | null | undefined {
  const t = v.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

function SettingRow({ label, hint, width, value, onChange, onSet, type, placeholder, pending }: {
  label: string; hint: string; width: number; value: string; onChange: (v: string) => void; onSet: () => void; type?: string; placeholder?: string; pending: boolean;
}): JSX.Element {
  const { t } = useTranslation("workspaces");
  return (
    <div className="ws-set-field" title={hint}>
      <span className="ws-set-label">{label}</span>
      <div className="ws-set-control">
        <input style={{ width }} {...(type ? { type } : {})} {...(type === "number" ? { min: 1 } : {})} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} />
        <Button variant="secondary" size="sm" onClick={onSet} disabled={pending}>{t("sections.set")}</Button>
      </div>
    </div>
  );
}

export function SettingsSection({ workspace }: { workspace: WorkspaceWithRoleDto }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const update = useUpdateWorkspaceMutation();
  const confirm = useConfirm();
  const [cap, setCap] = useState(workspace.maxConcurrency !== null ? String(workspace.maxConcurrency) : "");
  const [retention, setRetention] = useState(workspace.retentionDays !== null ? String(workspace.retentionDays) : "");
  const [labels, setLabels] = useState((workspace.allowedLabels ?? []).join(", "));
  const [quotaMb, setQuotaMb] = useState(workspace.artifactQuotaBytes !== null ? String(Math.round(workspace.artifactQuotaBytes / (1024 * 1024))) : "");

  const setCapVal = (): void => { const n = parseSetting(cap); if (n !== undefined) update.mutate({ id: workspace.id, body: { maxConcurrency: n } }); };
  const setRetentionVal = (): void => { const n = parseSetting(retention); if (n !== undefined) update.mutate({ id: workspace.id, body: { retentionDays: n } }); };
  const setLabelsVal = (): void => {
    const list = labels.split(",").map((l) => l.trim()).filter((l) => l !== "");
    update.mutate({ id: workspace.id, body: { allowedLabels: list.length > 0 ? list : null } });
  };
  const setQuotaVal = (): void => { const mb = parseSetting(quotaMb); if (mb !== undefined) update.mutate({ id: workspace.id, body: { artifactQuotaBytes: mb === null ? null : mb * 1024 * 1024 } }); };
  const toggleArchive = async (): Promise<void> => {
    if (!workspace.archived) {
      const ok = await confirm({ title: t("sections.archiveTitle"), body: t("sections.archiveBody", { name: workspace.name }), confirmLabel: t("sections.archive"), cancelLabel: t("sections.keepActive"), info: true });
      if (!ok) return;
    }
    update.mutate({ id: workspace.id, body: { archived: !workspace.archived } });
  };

  return (
    <Section
      title={t("sections.settings")}
      action={<Button variant="secondary" size="sm" onClick={() => void toggleArchive()}>{workspace.archived ? t("sections.unarchive") : t("sections.archive")}</Button>}
    >
      {workspace.capabilities.manageSettings ? <>
        <SettingRow label={t("sections.maxRuns")} hint={t("sections.maxRunsHint")} width={90} type="number" placeholder="∞" value={cap} onChange={setCap} onSet={setCapVal} pending={update.isPending} />
        <SettingRow label={t("sections.retention")} hint={t("sections.retentionHint")} width={90} type="number" placeholder={t("sections.default")} value={retention} onChange={setRetention} onSet={setRetentionVal} pending={update.isPending} />
        <SettingRow label={t("sections.workerLabels")} hint={t("sections.workerLabelsHint")} width={220} placeholder={t("sections.any")} value={labels} onChange={setLabels} onSet={setLabelsVal} pending={update.isPending} />
        <SettingRow label={t("sections.quota")} hint={t("sections.quotaHint")} width={110} type="number" placeholder="∞" value={quotaMb} onChange={setQuotaMb} onSet={setQuotaVal} pending={update.isPending} />
      </> : <p className="ws-sec-empty">{t("sections.readOnly")}</p>}
    </Section>
  );
}

/** "Add member" form modal — mirrors the workspace-create modal pattern. */
function MemberAddModal({ pending, onSubmit, onCancel }: {
  pending: boolean;
  onSubmit: (body: { userId: string; role: WorkspaceRole }) => void;
  onCancel: () => void;
}): JSX.Element {
  const { t } = useTranslation(["workspaces", "common"]);
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("workspace_member");
  const submit = (e: React.FormEvent): void => { e.preventDefault(); if (userId.trim() === "") return; onSubmit({ userId: userId.trim(), role }); };
  return (
    <form className="fmodal" onSubmit={submit}>
      <div className="fmodal-head">
        <span className="fmodal-glyph" aria-hidden="true"><UserPlus className="icon" /></span>
        <h3 className="fmodal-title" id="ws-member-title">{t("sections.addMember")}</h3>
        <button type="button" className="fmodal-x" onClick={onCancel} aria-label={t("actions.close", { ns: "common" })}><X className="icon" aria-hidden="true" /></button>
      </div>
      <div className="fmodal-body">
        <label className="field">
          <span>{t("sections.userId")}</span>
          {/* i18n-ignore -- technical identifier prefix */}
          <input autoFocus value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="usr_…" aria-label={t("sections.userIdAdd")} />
          <span className="field-hint">{t("sections.userHint")}</span>
        </label>
        <label className="field">
          <span>{t("sections.role")}</span>
          <select value={role} onChange={(e) => setRole(e.target.value as WorkspaceRole)} aria-label={t("sections.newMemberRole")}>
            {ROLES.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
          </select>
        </label>
      </div>
      <div className="fmodal-foot">
        <Button variant="secondary" onClick={onCancel}>{t("actions.cancel", { ns: "common" })}</Button>
        <Button type="submit" variant="primary" disabled={userId.trim() === "" || pending}>{t("sections.addMember")}</Button>
      </div>
    </form>
  );
}

export function MembersSection({ workspaceId }: { workspaceId: string }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const members = useWorkspaceMembersQuery(workspaceId, true);
  const add = useAddWorkspaceMemberMutation(workspaceId);
  const setRole = useSetWorkspaceMemberRoleMutation(workspaceId);
  const remove = useRemoveWorkspaceMemberMutation(workspaceId);
  const confirm = useConfirm();
  const selfId = useMeQuery().data?.id;
  const [adding, setAdding] = useState(false);
  const rows = members.data ?? [];
  const roleOptions = ROLES.map((role) => ({ value: role, label: roleLabel(role) }));
  // The earliest-joined member is (effectively) the owner — the workspace creator.
  const ownerId = rows.length > 0 ? rows.reduce((a, b) => (b.createdAt < a.createdAt ? b : a)).userId : null;
  const removeMember = async (m: { userId: string; userName: string }): Promise<void> => {
    if (await confirm({ title: t("sections.removeTitle"), body: t("sections.removeBody", { name: m.userName }), confirmLabel: t("sections.remove"), danger: true })) remove.mutate(m.userId);
  };
  const changeMemberRole = async (m: { userId: string; userName: string; role: WorkspaceRole }, role: WorkspaceRole): Promise<void> => {
    if (role === m.role) return;
    if (await confirm({ title: t("sections.changeRoleTitle"), body: t("sections.changeRoleBody", { name: m.userName, from: roleLabel(m.role), to: roleLabel(role) }), confirmLabel: t("sections.changeRole") })) {
      setRole.mutate({ userId: m.userId, role });
    }
  };

  const columns: Column<WorkspaceMemberDto>[] = [
    {
      key: "member",
      header: t("sections.member"),
      primary: true,
      cell: (m) => (
        <span className="ws-m-name">
          <span className="ws-mavatar" aria-hidden="true" style={{ background: avatarColor(m.userId) }}>{initials(m.userName)}</span>
          <span className="ellip">{m.userName}</span>
          {m.userId === selfId ? <span className="ws-m-owner you">{t("sections.you")}</span> : m.userId === ownerId && <span className="ws-m-owner">{t("sections.owner")}</span>}
        </span>
      ),
    },
    { key: "id", header: t("sections.userId"), hideBelow: "tablet", cell: (m) => <code className="ws-m-id">{m.userId}</code> },
    {
      key: "role",
      header: t("sections.role"),
      cell: (m) => <Select ariaLabel={t("sections.roleFor", { name: m.userName })} options={roleOptions} value={m.role} disabled={m.userId === selfId} onChange={(role) => void changeMemberRole(m, role as WorkspaceRole)} />,
    },
  ];

  return (
    <Section title={t("sections.members")} count={rows.length} flush action={<Button variant="ghost" size="sm" onClick={() => setAdding(true)}><Plus className="icon" aria-hidden="true" /> {t("sections.addMember")}</Button>}>
      {rows.length === 0 ? <EmptyState size="compact" title={t("sections.noMembers")} description={t("sections.noMembersDescription")} /> : (
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(m) => m.userId}
          ariaLabel={t("sections.workspaceMembers")}
          rowActions={(m) => (
            <Button variant={m.userId === selfId ? "ghost" : "danger"} size="sm" iconOnly disabled={m.userId === selfId} title={m.userId === selfId ? t("sections.cannotRemoveSelf") : t("sections.removeMember")} aria-label={t("sections.removeName", { name: m.userName })} onClick={() => void removeMember(m)}>
              <Trash2 className="icon" aria-hidden="true" />
            </Button>
          )}
        />
      )}
      {adding && (
        <Modal labelledBy="ws-member-title" onClose={() => setAdding(false)}>
          <MemberAddModal
            pending={add.isPending}
            onCancel={() => setAdding(false)}
            onSubmit={(body) => add.mutate(body, { onSuccess: () => setAdding(false) })}
          />
        </Modal>
      )}
    </Section>
  );
}

function ServiceAccountAddModal({ pending, onSubmit, onCancel }: {
  pending: boolean;
  onSubmit: (body: { name: string; workspaceRole: WorkspaceRole }) => void;
  onCancel: () => void;
}): JSX.Element {
  const { t } = useTranslation(["workspaces", "common"]);
  const [name, setName] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("workspace_member");
  const submit = (e: React.FormEvent): void => { e.preventDefault(); if (name.trim() === "") return; onSubmit({ name: name.trim(), workspaceRole: role }); };
  return (
    <form className="fmodal" onSubmit={submit}>
      <div className="fmodal-head">
        <span className="fmodal-glyph" aria-hidden="true"><KeyRound className="icon" /></span>
        <h3 className="fmodal-title" id="ws-sa-title">{t("sections.saAdd")}</h3>
        <button type="button" className="fmodal-x" onClick={onCancel} aria-label={t("actions.close", { ns: "common" })}><X className="icon" aria-hidden="true" /></button>
      </div>
      <div className="fmodal-body">
        <label className="field">
          <span>{t("sections.saName")}</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t("sections.saNamePlaceholder")} aria-label={t("sections.saName")} />
          <span className="field-hint">{t("sections.saHint")}</span>
        </label>
        <label className="field">
          <span>{t("sections.role")}</span>
          <select value={role} onChange={(e) => setRole(e.target.value as WorkspaceRole)} aria-label={t("sections.saRoleLabel")}>
            {ROLES.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
          </select>
        </label>
      </div>
      <div className="fmodal-foot">
        <Button variant="secondary" onClick={onCancel}>{t("actions.cancel", { ns: "common" })}</Button>
        <Button type="submit" variant="primary" disabled={name.trim() === "" || pending}>{t("sections.saAdd")}</Button>
      </div>
    </form>
  );
}

/** Token-only automation identities confined to this one workspace. Create shows
 * the token once; rotate/delete manage its lifecycle. Capability-gated. */
export function ServiceAccountsSection({ workspaceId }: { workspaceId: string }): JSX.Element {
  const { t } = useTranslation(["workspaces", "common"]);
  const accounts = useWorkspaceServiceAccountsQuery(workspaceId, true);
  const create = useCreateWorkspaceServiceAccountMutation(workspaceId);
  const rotate = useRotateWorkspaceServiceAccountTokenMutation(workspaceId);
  const remove = useDeleteWorkspaceServiceAccountMutation(workspaceId);
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const [shown, setShown] = useState<UserTokenDto | null>(null);
  const rows = accounts.data ?? [];

  const removeAccount = async (u: UserDto): Promise<void> => {
    if (await confirm({ title: t("sections.saRemoveTitle"), body: t("sections.saRemoveBody", { name: u.name }), confirmLabel: t("sections.saRemove"), danger: true })) remove.mutate(u.id);
  };
  const rotateToken = async (u: UserDto): Promise<void> => {
    if (await confirm({ title: t("sections.saRotateTitle"), body: t("sections.saRotateBody", { name: u.name }), confirmLabel: t("sections.saRotate"), danger: true })) {
      void rotate.mutateAsync(u.id).then(setShown);
    }
  };

  const columns: Column<UserDto>[] = [
    { key: "sa", header: t("sections.saName"), primary: true, cell: (u) => (
      <span className="ws-m-name">
        <span className="ws-mavatar" aria-hidden="true" style={{ background: avatarColor(u.id) }}>{initials(u.name)}</span>
        <span className="ellip">{u.name}</span>
      </span>
    ) },
    { key: "id", header: t("sections.userId"), hideBelow: "tablet", cell: (u) => <code className="ws-m-id">{u.id}</code> },
    { key: "created", header: t("sections.saCreated"), hideBelow: "tablet", cell: (u) => <span className="dt-muted">{fmtAgo(u.createdAt)}</span> },
  ];

  return (
    <Section title={t("sections.serviceAccounts")} count={rows.length} flush action={<Button variant="ghost" size="sm" onClick={() => setAdding(true)}><Plus className="icon" aria-hidden="true" /> {t("sections.saAdd")}</Button>}>
      {shown && <TokenOnce intro={t("sections.saTokenIntro", { name: shown.name })} secrets={[{ label: t("sections.saToken"), value: shown.token }]} copyValue={shown.token} onDismiss={() => setShown(null)} />}
      {rows.length === 0 ? <EmptyState size="compact" title={t("sections.noServiceAccounts")} description={t("sections.noServiceAccountsDescription")} /> : (
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(u) => u.id}
          ariaLabel={t("sections.serviceAccounts")}
          rowActions={(u) => (
            <>
              <Button variant="ghost" size="sm" onClick={() => void rotateToken(u)}>{t("sections.saRotate")}</Button>
              <Button variant="danger" size="sm" iconOnly title={t("sections.saRemove")} aria-label={t("sections.saRemoveName", { name: u.name })} onClick={() => void removeAccount(u)}>
                <Trash2 className="icon" aria-hidden="true" />
              </Button>
            </>
          )}
        />
      )}
      {adding && (
        <Modal labelledBy="ws-sa-title" onClose={() => setAdding(false)}>
          <ServiceAccountAddModal
            pending={create.isPending}
            onCancel={() => setAdding(false)}
            onSubmit={(body) => create.mutate(body, { onSuccess: (tok) => { setShown(tok); setAdding(false); } })}
          />
        </Modal>
      )}
    </Section>
  );
}

/** Read-only credentials summary for the admin workspace inspector. Typed create,
 * rotate, and detail live on the dedicated `/w/:slug/credentials` page. */
export function CredentialsSection({ workspace }: { workspace: { id: string; slug: string; name: string } }): JSX.Element {
  const { t } = useTranslation("workspaces");
  const credentialLabels: Record<string, string> = { secretText: t("sections.secretText"), secretFile: t("sections.secretFile"), usernamePassword: t("sections.usernamePassword"), sshPrivateKey: t("sections.sshKey") };
  const creds = useWorkspaceCredentialsQuery(workspace.id, true);
  const rows = creds.data ?? [];
  return (
    <Section
      title={t("sections.credentials")}
      count={rows.length}
      action={<Link className="ws-manage-link" to={`/w/${encodeURIComponent(workspace.slug)}/credentials`}>{t("sections.manage")} <ArrowRight className="icon" aria-hidden="true" /></Link>}
    >
      {rows.length === 0 ? <EmptyState size="compact" title={t("sections.noCredentials")} description={t("sections.noCredentialsDescription")} /> : (
        <DataList
          className="ws-cred-ro"
          ariaLabel={t("sections.workspaceCredentials")}
          items={rows}
          itemKey={(c) => c.id}
          renderItem={(c) => (
            <div className="ws-cred-ro-item">
              <KeyRound className="icon" aria-hidden="true" />
              <span className="ws-cred-ro-name">{c.name}</span>
              <span className="cred-badge">{credentialLabels[c.type] ?? c.type}</span>
            </div>
          )}
        />
      )}
    </Section>
  );
}

export function AuditSection({ workspaceId, slug }: { workspaceId: string; slug: string }): JSX.Element | null {
  const { t } = useTranslation("workspaces");
  const audit = useWorkspaceAuditQuery(workspaceId, true);
  const rows = audit.data?.pages.flat() ?? [];
  if (audit.isError) return null;
  return (
    <Section title={t("sections.activity")} flush action={<Link className="ws-manage-link" to={`/w/${encodeURIComponent(slug)}/activity`}>{t("sections.fullAudit")} <ArrowRight className="icon" aria-hidden="true" /></Link>}>
      {rows.length === 0 ? <EmptyState size="compact" title={t("sections.noActivity")} description={t("sections.noActivityDescription")} /> : (
        <DataList
          className="audit-page ws-audit-embed"
          ariaLabel={t("sections.recentActivity")}
          items={rows.slice(0, 20)}
          itemKey={(e) => String(e.seq)}
          renderItem={(e) => <AuditEventRow event={e} />}
        />
      )}
    </Section>
  );
}
